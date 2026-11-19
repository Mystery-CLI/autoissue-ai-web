import { githubFetch, githubFetchAll } from "@/lib/github";
import { planIssues, proposeFix } from "@/lib/agent";
import { inspectIssueDiscussion, loadRepositoryInstructions, publishIssueChanges } from "@/lib/github-workflow";

const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "vendor", "coverage", "target", ".venv"]);
const SECRET_FILE = /(^|\/)(\.env($|\.)|.*\.(pem|key|p12|pfx)|id_rsa|id_ed25519|secrets?\.json|credentials?\.json)/i;
const FORBIDDEN = /(^|\/)(\.github|\.vercel|node_modules|dist|build|coverage|vendor|target)(\/|$)|(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|Cargo\.lock|requirements[^/]*\.txt|.*\.test\.[^/]+|.*\.spec\.[^/]+|.*_test\.[^/]+)$/i;
const SOURCE = /\.(py|js|jsx|ts|tsx|go|rs|java|cs|php|rb|swift|kt|html|css|scss|md|toml|ya?ml|json)$/i;
function validPath(path: string) { return typeof path === "string" && path.length < 240 && !path.startsWith("/") && !path.split("/").includes("..") && !SECRET_FILE.test(path) && !FORBIDDEN.test(path) && SOURCE.test(path); }
function pickFiles(tree: any[], issue: any) {
  const words = `${issue.title} ${issue.body || ""}`.toLowerCase().match(/[a-z0-9_]{3,}/g) || [];
  const files = tree.filter((x) => x.type === "blob" && validPath(x.path) && !x.path.split("/").some((p: string) => SKIP_DIRS.has(p)));
  return files.map((f) => ({ ...f, score: words.reduce((s, w) => s + (f.path.toLowerCase().includes(w) ? 3 : 0), 0) + (/(src|app|lib|pages)\//i.test(f.path) ? 1 : 0) }))
    .sort((a, b) => b.score - a.score || a.path.split("/").length - b.path.split("/").length).slice(0, 18);
}
type IssueProgressEvent = { issue: number; stage: string; message: string };
type ProgressCallback = (event: IssueProgressEvent) => void;

export async function createIssuePullRequest(fullName: string, issueNumber: number, onProgress?: ProgressCallback) {
  const progress = (stage: string, message: string) => onProgress?.({ issue: issueNumber, stage, message });
  progress("validating", "Checking issue status, permissions, and existing pull requests.");
  const [repo, issue, pulls, discussion] = await Promise.all([
    githubFetch<any>(`/repos/${fullName}`),
    githubFetch<any>(`/repos/${fullName}/issues/${issueNumber}`),
    githubFetchAll<any>(`/repos/${fullName}/pulls?state=all`),
    inspectIssueDiscussion(fullName, issueNumber),
  ]);
  if (issue.pull_request) throw new Error("That number is a pull request, not an issue.");
  if (issue.state !== "open") throw new Error("This issue is no longer open.");
  const hasPr = pulls.some((p) => new RegExp(`(?:^|[^\\w])#${issueNumber}(?:\\b|$)`, "i").test(`${p.title}\n${p.body || ""}`));
  if (hasPr || discussion.linkedPullRequest) throw new Error("An existing linked pull request was found. Skipping to avoid duplicates.");
  if (issue.locked) throw new Error("This issue conversation is locked. AutoIssue will not modify it.");
  progress("analyzing", "Inspecting the repository and locating relevant source files.");
  const base = repo.default_branch;
  const ref = await githubFetch<any>(`/repos/${fullName}/git/ref/heads/${encodeURIComponent(base).replaceAll("%2F", "/")}`);
  const commit = await githubFetch<any>(`/repos/${fullName}/git/commits/${ref.object.sha}`);
  const tree = await githubFetch<any>(`/repos/${fullName}/git/trees/${commit.tree.sha}?recursive=1`);
  if (tree.truncated) throw new Error("Repository tree is too large to safely scan in one pass. Narrow the repository or try a smaller project.");
  const instructions = await loadRepositoryInstructions(fullName, tree.tree || []);
  const candidates = pickFiles(tree.tree || [], issue);
  const contents: { path: string; content: string }[] = [];
  for (const file of candidates) {
    if (file.size > 12000) continue;
    try {
      const blob = await githubFetch<any>(`/repos/${fullName}/git/blobs/${file.sha}`);
      if (blob.encoding !== "base64") continue;
      const text = Buffer.from(blob.content.replace(/\n/g, ""), "base64").toString("utf8");
      if (text.includes("\u0000") || text.length > 12000) continue;
      contents.push({ path: file.path, content: text });
    } catch { /* skip unreadable candidate */ }
    if (contents.length >= 8 || contents.reduce((sum, file) => sum + file.content.length, 0) >= 60000) break;
  }
  if (!contents.length) throw new Error("No suitable source files could be read. AutoIssue will not guess a fix.");
  progress("fixing", "Preparing and reviewing a proposed code change.");
  const proposal = await proposeFix(issue, contents, { discussion: discussion.comments, timeline: discussion.timeline, repositoryInstructions: instructions });
  if (proposal.skip) { progress("needs_attention", proposal.reason || "The issue needs human review."); return { status: "skipped", reason: proposal.reason }; }
  const allowed = new Map(contents.map((f) => [f.path, f.content]));
  const changes = proposal.changes;
  for (const change of changes) {
    if (!validPath(change.path) || !allowed.has(change.path)) throw new Error(`The proposed change targets an unapproved or unseen file: ${change.path}`);
    if (typeof change.content !== "string" || change.content.length > 40000 || change.content.includes("\u0000")) throw new Error(`Invalid proposed file content: ${change.path}`);
    if (change.content === allowed.get(change.path)) throw new Error(`No actual change was proposed for ${change.path}.`);
  }
  const branch = `autoissue/issue-${issueNumber}-${Date.now().toString(36)}`;
  const body = `## Summary\n${proposal.summary}\n\nCloses #${issueNumber}\n\n---\n**Created by AutoIssue AI after your explicit approval.**\n\n- Tests: not run (disabled by project policy)\n- Builds: not run (disabled by project policy)\n- Review the complete diff before merging. AutoIssue AI never merges pull requests.`;
  progress("creating_pr", "Code changes are ready. Creating the branch and pull request.");
  const published = await publishIssueChanges({
    fullName, repo, base, baseSha: ref.object.sha, baseTreeSha: commit.tree.sha,
    branch, title: `Fix #${issueNumber}: ${issue.title}`.slice(0, 250), body, changes, issueNumbers: [issueNumber],
  });
  progress("completed", "Pull request created successfully.");
  return { status: "created", ...published, summary: proposal.summary, changedFiles: changes.map((change) => change.path) };
}


type CombinedIssueResult = { issue: number; status: "created" | "needs_attention"; summary?: string; plan: string[]; reason?: string };

async function readIssueFiles(fullName: string, tree: any[], issue: any) {
  const candidates = pickFiles(tree, issue).filter((file) => file.size <= 12000).slice(0, 12);
  const blobs = await Promise.allSettled(candidates.map(async (file) => {
    const blob = await githubFetch<any>("/repos/" + fullName + "/git/blobs/" + file.sha);
    if (blob.encoding !== "base64") return null;
    const content = Buffer.from(blob.content.replace(/\n/g, ""), "base64").toString("utf8");
    if (content.includes("\u0000") || content.length > 12000) return null;
    return { path: file.path, content };
  }));
  const selected: { path: string; content: string }[] = [];
  let total = 0;
  for (const item of blobs) {
    if (item.status !== "fulfilled" || !item.value) continue;
    if (selected.length >= 8 || total + item.value.content.length > 60000) break;
    selected.push(item.value); total += item.value.content.length;
  }
  return selected;
}

export async function createCombinedIssuePullRequest(fullName: string, issueNumbers: number[], onProgress?: ProgressCallback) {
  const progress = (issue: number, stage: string, message: string) => onProgress?.({ issue, stage, message });
  for (const number of issueNumbers) progress(number, "queued", "Waiting to be processed.");
  if (!issueNumbers.length || issueNumbers.length > 50) throw new Error("Select between 1 and 50 issues for one combined pull request.");
  const [repo, issues, pulls, discussions] = await Promise.all([
    githubFetch<any>("/repos/" + fullName),
    Promise.all(issueNumbers.map((number) => githubFetch<any>("/repos/" + fullName + "/issues/" + number))),
    githubFetchAll<any>("/repos/" + fullName + "/pulls?state=all"),
    Promise.all(issueNumbers.map((number) => inspectIssueDiscussion(fullName, number))),
  ]);
  const base = repo.default_branch;
  for (let i = 0; i < issues.length; i++) {
    progress(issues[i].number, "validating", "Checking issue status and duplicate pull requests.");
    const issue = issues[i];
    if (issue.pull_request || issue.state !== "open") throw new Error("Issue #" + issue.number + " is no longer an open issue.");
    const textLinked = pulls.some((pr) => new RegExp("(?:^|[^\\w])#" + issue.number + "(?:\\b|$)", "i").test((pr.title || "") + "\n" + (pr.body || "")));
    if (discussions[i]?.linkedPullRequest || textLinked) throw new Error("Issue #" + issue.number + " already has a linked pull request. Refresh the scan first.");
    if (issue.locked) throw new Error("Issue #" + issue.number + " has a locked conversation.");
  }
  const ref = await githubFetch<any>("/repos/" + fullName + "/git/ref/heads/" + encodeURIComponent(base).replaceAll("%2F", "/"));
  const commit = await githubFetch<any>("/repos/" + fullName + "/git/commits/" + ref.object.sha);
  const tree = await githubFetch<any>("/repos/" + fullName + "/git/trees/" + commit.tree.sha + "?recursive=1");
  if (tree.truncated) throw new Error("Repository tree is too large to safely scan in one pass.");
  for (const issue of issues) progress(issue.number, "planning", "Breaking the request into implementation tasks.");
  const issuePlans = await planIssues(issues);
  const plansByIssue = new Map(issuePlans.map((plan) => [plan.issueNumber, plan]));
  const orderedIssues = issuePlans.map((plan) => issues.find((issue) => issue.number === plan.issueNumber)).filter(Boolean) as any[];
  const instructions = await loadRepositoryInstructions(fullName, tree.tree || []);
  const issueResults: CombinedIssueResult[] = [];
  const combined = new Map<string, { content: string; issue: number }>();

  // Bounded parallelism reduces latency without flooding the free model provider.
  // Every selected issue receives a result, even when its model call fails.
  for (let start = 0; start < orderedIssues.length; start += 3) {
    const batch = orderedIssues.slice(start, start + 3);
    const batchResults = await Promise.allSettled(batch.map(async (issue) => {
      progress(issue.number, "analyzing", "Finding the relevant files and understanding the existing implementation.");
      const index = issues.findIndex((item) => item.number === issue.number);
      const files = await readIssueFiles(fullName, tree.tree || [], issue);
      if (!files.length) throw new Error("No suitable source files could be read from the repository.");
      const discussion = discussions[index];
      progress(issue.number, "fixing", "Implementing the planned change and checking it against repository rules.");
      const proposal = await proposeFix(issue, files, { discussion: discussion?.comments || [], timeline: discussion?.timeline || [], repositoryInstructions: instructions, plan: plansByIssue.get(issue.number) });
      return { issue, files, proposal };
    }));
    for (let i = 0; i < batchResults.length; i++) {
      const outcome = batchResults[i];
      const issue = batch[i];
      if (outcome.status === "rejected") {
        const reason = outcome.reason instanceof Error ? outcome.reason.message : "Implementation failed after planning.";
        progress(issue.number, "needs_attention", reason);
        issueResults.push({ issue: issue.number, status: "needs_attention", plan: plansByIssue.get(issue.number)?.tasks || [], reason });
        continue;
      }
      const proposal = outcome.value.proposal;
      if (proposal.skip) {
        progress(issue.number, "needs_attention", proposal.reason || "The issue needs human review.");
        issueResults.push({ issue: issue.number, status: "needs_attention", plan: proposal.plan?.length ? proposal.plan : (plansByIssue.get(issue.number)?.tasks || []), reason: proposal.reason });
        continue;
      }
      const allowed = new Map(outcome.value.files.map((file) => [file.path, file.content]));
      const staged = new Map<string, string>();
      let conflict = "";
      for (const change of proposal.changes) {
        if (!validPath(change.path) || !allowed.has(change.path)) { conflict = "The proposal targeted an unapproved or unseen file: " + change.path; break; }
        if (typeof change.content !== "string" || change.content.length > 40000 || change.content.includes("\u0000") || change.content === allowed.get(change.path)) { conflict = "The proposal contained invalid or unchanged content for " + change.path + "."; break; }
        const existing = combined.get(change.path);
        if (existing && existing.content !== change.content) { conflict = "Its proposed edit conflicts with issue #" + existing.issue + " in " + change.path + "."; break; }
        staged.set(change.path, change.content);
      }
      if (conflict) { progress(issue.number, "needs_attention", conflict); issueResults.push({ issue: issue.number, status: "needs_attention", plan: proposal.plan?.length ? proposal.plan : (plansByIssue.get(issue.number)?.tasks || []), reason: conflict }); continue; }
      for (const [path, content] of staged) combined.set(path, { content, issue: issue.number });
      progress(issue.number, "ready_for_pr", "Safe changes prepared; waiting for the combined pull request.");
      issueResults.push({ issue: issue.number, status: "created", summary: proposal.summary, plan: proposal.plan?.length ? proposal.plan : (plansByIssue.get(issue.number)?.tasks || []) });
    }
  }

  const completed = issueResults.filter((item) => item.status === "created");
  const needsAttention = issueResults.filter((item) => item.status === "needs_attention");
  if (!combined.size) {
    for (const item of issueResults) progress(item.issue, "needs_attention", item.reason || "No safe code change was produced.");
    return { status: "needs_attention", reason: "No selected issue produced a safe file change. Every selected issue is listed with its task breakdown and blocker.", issueResults, includedIssues: [] };
  }

  const branch = "autoissue/batch-" + issueNumbers.join("-") + "-" + Date.now().toString(36);
  const changes = [...combined.entries()].map(([path, value]) => ({ path, content: value.content }));
  const closes = completed.map((item) => "Closes #" + item.issue).join("\n");
  const report = issueResults.map((item) => item.status === "created"
    ? "- [x] #" + item.issue + ": " + (item.summary || "Implemented") + "\n  - Tasks: " + (item.plan.join("; ") || "Implementation completed")
    : "- [ ] #" + item.issue + ": NEEDS ATTENTION — " + (item.reason || "Blocked") + "\n  - Tasks: " + (item.plan.join("; ") || "Further investigation required")).join("\n");
  const body = "## Selected issue coverage\n" + report + "\n\n## Implemented issues\n" + completed.map((item) => "- #" + item.issue + ": " + (item.summary || "Implemented")).join("\n") + "\n\n" + closes + "\n\n---\n**Created by AutoIssue AI after your explicit approval.**\n\n- Every selected issue is accounted for above; unchecked items are not claimed as fixed.\n- Tests: not run (disabled by project policy)\n- Builds: not run (disabled by project policy)\n- Review the complete diff before merging. AutoIssue AI never merges pull requests.";
  for (const item of completed) progress(item.issue, "creating_pr", "Changes are ready. Publishing the combined branch and pull request.");
  const published = await publishIssueChanges({
    fullName, repo, base, baseSha: ref.object.sha, baseTreeSha: commit.tree.sha, branch,
    title: "Fix " + completed.length + " of " + issues.length + " selected issue(s): " + issues.map((issue) => "#" + issue.number).join(", "),
    body, changes, issueNumbers: completed.map((item) => item.issue),
  });
  for (const item of completed) progress(item.issue, "completed", "Included in the combined pull request.");
  for (const item of needsAttention) progress(item.issue, "needs_attention", item.reason || "Needs human attention.");
  return { status: "created", ...published, includedIssues: completed.map((item) => item.issue), needsAttention: needsAttention.map((item) => ({ issue: item.issue, reason: item.reason, plan: item.plan })), issueResults };
}
