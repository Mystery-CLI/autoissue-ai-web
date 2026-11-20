import { githubFetch } from "@/lib/github";
import { proposeFix } from "@/lib/agent";
import { inspectIssueDiscussion, loadRepositoryInstructions, publishIssueChanges } from "@/lib/github-workflow";

const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "vendor", "coverage", "target", ".venv"]);
const SECRET_FILE = /(^|\/)(\.env($|\.)|.*\.(pem|key|p12|pfx)|id_rsa|id_ed25519|secrets?\.json|credentials?\.json)/i;
const FORBIDDEN = /(^|\/)(\.github|\.vercel|node_modules|dist|build|coverage|vendor|target)(\/|$)|(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|Cargo\.lock|requirements[^/]*\.txt|.*\.test\.[^/]+|.*\.spec\.[^/]+|.*_test\.[^/]+)$/i;
const SOURCE = /\.(py|js|jsx|ts|tsx|go|rs|java|cs|php|rb|swift|kt|html|css|scss|md|toml|ya?ml|json)$/i;
function validPath(path: string) { return typeof path === "string" && path.length < 240 && !path.startsWith("/") && !path.split("/").includes("..") && !SECRET_FILE.test(path) && !FORBIDDEN.test(path) && SOURCE.test(path); }
function issueSearchTerms(issue: any) {
  const text = `${issue.title} ${issue.body || ""}`.toLowerCase();
  const words = text.match(/[a-z0-9_]{3,}/g) || [];
  const stop = new Set(["the", "and", "for", "that", "this", "with", "from", "when", "should", "does", "have", "into", "after", "before", "issue", "bug"]);
  return { text, words: [...new Set(words.filter((word) => !stop.has(word)))] };
}

async function searchCodeCandidates(fullName: string, issue: any) {
  const { words } = issueSearchTerms(issue);
  const terms = words.filter((word) => word.length >= 4 && /^[a-z0-9_]+$/i.test(word)).slice(0, 3);
  if (!terms.length) return [];
  // Search terms independently: GitHub's code-search AND behavior can return
  // zero results when an issue contains several related but non-co-located words.
  const searches = await Promise.allSettled(terms.map(async (term) => {
    const query = "repo:" + fullName + " " + term;
    const response = await githubFetch<any>("/search/code?q=" + encodeURIComponent(query) + "&per_page=30");
    return response.items || [];
  }));
  const matches = new Map<string, any>();
  for (const search of searches) {
    if (search.status !== "fulfilled") continue;
    for (const item of search.value) {
      if (typeof item.path !== "string" || typeof item.sha !== "string" || !validPath(item.path)) continue;
      const previous = matches.get(item.path);
      matches.set(item.path, {
        path: item.path,
        sha: item.sha,
        size: Number(item.size || previous?.size || 24000),
        type: "blob",
        score: (previous?.score || 0) + 50,
      });
    }
  }
  return [...matches.values()];
}

function pickFiles(tree: any[], issue: any) {
  const { text, words } = issueSearchTerms(issue);
  const frontendIntent = /\b(react|frontend|front-end|component|route|routing|unmount|hook|state|search|filter|ui|page)\b/i.test(text);
  const contractIntent = /\b(contract|soroban|stellar|xdr|cid|immutable|attestation|on-chain|wasm)\b/i.test(text);
  const serverIntent = /\b(server|api|endpoint|middleware|request|response|cors|rate limit|preflight|database)\b/i.test(text);
  const files = tree.filter((x) => x.type === "blob" && validPath(x.path) && !x.path.split("/").some((p: string) => SKIP_DIRS.has(p)));
  return files.map((f) => {
    const path = f.path.toLowerCase();
    let score = words.reduce((sum, word) => sum + (path.includes(word) ? (word.length >= 6 ? 5 : 3) : 0), 0);
    if (/(^|\/)(src|app|lib|pages|components|hooks|context)\//i.test(f.path)) score += 2;
    if (frontendIntent && (/\.(tsx|jsx)$/.test(path) || /(^|\/)(frontend|web|client|ui)\//.test(path))) score += 9;
    if (frontendIntent && /(component|search|filter|route|navigation|context|hook)/i.test(path)) score += 8;
    if (contractIntent && /(^|\/)(contracts?|soroban|stellar|sdk)\//i.test(path)) score += 9;
    if (contractIntent && /\.(rs|ts|js)$/.test(path)) score += 3;
    if (serverIntent && /(^|\/)(server|api|middleware|routes?|src)\//i.test(path)) score += 7;
    if (/\.(test|spec)\.[^.]+$|_test\.[^.]+$/i.test(path)) score -= 100;
    if (/^(docs|documentation)\//i.test(path)) score -= 2;
    return { ...f, score };
  }).sort((a, b) => b.score - a.score || a.path.split("/").length - b.path.split("/").length).slice(0, 20);
}
type IssueProgressEvent = { issue: number; stage: string; message: string };
type ProgressCallback = (event: IssueProgressEvent) => void;

// AI-generated prose is untrusted. Never let it add GitHub issue-closing
// directives; only the deterministic issue list below may close issues.
function cleanAiText(value: unknown, fallback = "") {
  const cleaned = String(value ?? fallback)
    .replace(/(?:^|\\n)\\s*(?:closes?|fix(?:es|ed)?|resolves?)\\s+#\\d+\\b[^\\n]*/gi, "\\n")
    .replace(/\\b(?:closes?|fix(?:es|ed)?|resolves?)\\s+#\\d+\\b/gi, "")
    .replace(/\\n{3,}/g, "\\n\\n")
    .trim();
  return cleaned || fallback;
}

function cleanAiPlan(value: unknown) {
  return Array.isArray(value)
    ? value.map((item) => cleanAiText(item)).filter(Boolean).slice(0, 12)
    : [];
}

export async function createIssuePullRequest(fullName: string, issueNumber: number, onProgress?: ProgressCallback) {
  const progress = (stage: string, message: string) => onProgress?.({ issue: issueNumber, stage, message });
  progress("validating", "Checking issue status, permissions, and existing pull requests.");
  const [repo, issue, discussion] = await Promise.all([
    githubFetch<any>(`/repos/${fullName}`),
    githubFetch<any>(`/repos/${fullName}/issues/${issueNumber}`),
    inspectIssueDiscussion(fullName, issueNumber),
  ]);
  if (issue.pull_request) throw new Error("That number is a pull request, not an issue.");
  if (issue.state !== "open") throw new Error("This issue is no longer open.");
  if (discussion.linkedPullRequest) throw new Error("An existing linked pull request was found. Skipping to avoid duplicates.");
  if (issue.locked) throw new Error("This issue conversation is locked. AutoIssue will not modify it.");
  progress("finding_files", "Searching the repository for the real implementation, including alternate files if the issue reference is stale.");
  const base = repo.default_branch;
  const ref = await githubFetch<any>(`/repos/${fullName}/git/ref/heads/${encodeURIComponent(base).replaceAll("%2F", "/")}`);
  const commit = await githubFetch<any>(`/repos/${fullName}/git/commits/${ref.object.sha}`);
  const tree = await githubFetch<any>(`/repos/${fullName}/git/trees/${commit.tree.sha}?recursive=1`);
  if (tree.truncated) throw new Error("Repository tree is too large to safely scan in one pass. Narrow the repository or try a smaller project.");
  const [instructions, contents] = await Promise.all([
    loadRepositoryInstructions(fullName, tree.tree || []),
    readIssueFiles(fullName, tree.tree || [], issue),
  ]);
  if (!contents.length) throw new Error("No suitable source files could be read. AutoIssue will not guess a fix.");
  progress("writing_fix", "Generating a best-effort code change. AutoIssue can make one recovery request if the first response is unusable.");
  const proposal = await proposeFix(issue, contents, { repository: fullName, discussion: discussion.comments, timeline: discussion.timeline, repositoryInstructions: instructions, onProgress: (stage, message) => progress(stage, message) });
  if (proposal.skip) {
    const reason = proposal.reason || "The issue needs human review after the repository-wide salvage attempt.";
    progress("needs_attention", reason);
    return { status: "needs_attention", reason };
  }
  const allowed = new Map(contents.map((f) => [f.path, f.content]));
  const changes = proposal.changes;
  for (const change of changes) {
    if (!validPath(change.path) || !allowed.has(change.path)) throw new Error(`The proposed change targets an unapproved or unseen file: ${change.path}`);
    if (typeof change.content !== "string" || change.content.length > 80000 || change.content.includes("\u0000")) throw new Error(`Invalid proposed file content: ${change.path}`);
    if (change.content === allowed.get(change.path)) throw new Error(`No actual change was proposed for ${change.path}.`);
  }
  const summary = cleanAiText(proposal.summary, `Implemented a fix for issue #${issueNumber}.`);
  const branch = `autoissue/issue-${issueNumber}-${Date.now().toString(36)}`;
  const body = `## Summary\n${summary}\n\nCloses #${issueNumber}\n\n---\n**Created by AutoIssue AI after your explicit approval.**\n\n- Tests: not run (disabled by project policy)\n- Builds: not run (disabled by project policy)\n- Review the complete diff before merging. AutoIssue AI never merges pull requests.`;
  progress("saving_changes", "Saving the proposed code changes to a new branch.");
  const published = await publishIssueChanges({
    fullName, repo, base, baseSha: ref.object.sha, baseTreeSha: commit.tree.sha,
    branch, title: `Fix #${issueNumber}: ${issue.title}`.slice(0, 250), body, changes, issueNumbers: [issueNumber],
  });
  progress("completed", "Pull request created successfully.");
  return { status: "created", ...published, summary, changedFiles: changes.map((change) => change.path) };
}


type CombinedIssueResult = { issue: number; status: "created" | "needs_attention"; summary?: string; plan: string[]; reason?: string };

async function readIssueFiles(fullName: string, tree: any[], issue: any) {
  const issueText = `${issue.title || ""}\n${issue.body || ""}`;
  const namedPaths = [...issueText.matchAll(/(?:^|\n)\s*(?:file|path)\s*:\s*[`"']?([^\n`"']+)[`"']?/gi)]
    .map((match) => match[1].trim().replace(/\\/g, "/").replace(/^\.\//, ""));
  const codeMatches = await searchCodeCandidates(fullName, issue);
  const candidateMap = new Map<string, any>();
  for (const file of pickFiles(tree, issue)) candidateMap.set(file.path, file);
  for (const match of codeMatches) {
    const existing = candidateMap.get(match.path);
    candidateMap.set(match.path, {
      ...(existing || match),
      ...(!existing ? match : {}),
      score: (existing?.score || 0) + 50,
      sha: match.sha,
      size: match.size || existing?.size || 24000,
    });
  }
  const rankedCandidates = [...candidateMap.values()].map((file) => {
    const normalizedFile = file.path.toLowerCase();
    const namedMatch = namedPaths.some((named) => {
      const normalizedNamed = named.toLowerCase();
      const basename = normalizedNamed.split("/").pop();
      return normalizedFile === normalizedNamed
        || normalizedFile.endsWith("/" + normalizedNamed)
        || normalizedFile.split("/").pop() === basename;
    });
    return { ...file, score: file.score + (namedMatch ? 1000 : 0) };
  }).sort((left, right) => right.score - left.score);
  // GitHub's own code search finds actual symbol/text matches; tree ranking
  // remains the fallback for repositories where code search is unavailable.
  const candidates = rankedCandidates.filter((file) => file.size <= 30000).slice(0, 20);
  const blobs = await Promise.allSettled(candidates.map(async (file) => {
    const blob = await githubFetch<any>("/repos/" + fullName + "/git/blobs/" + file.sha);
    if (blob.encoding !== "base64") return null;
    const content = Buffer.from(blob.content.replace(/\n/g, ""), "base64").toString("utf8");
    if (content.includes("\u0000") || content.length > 30000) return null;
    const { words } = issueSearchTerms(issue);
    const lower = content.toLowerCase();
    const contentScore = words.reduce((sum, word) => sum + (lower.includes(word) ? (word.length >= 6 ? 2 : 1) : 0), 0);
    return { path: file.path, content, score: file.score + contentScore };
  }));
  const ranked = blobs
    .filter((item): item is PromiseFulfilledResult<{path:string;content:string;score:number}> => item.status === "fulfilled" && Boolean(item.value))
    .map((item) => item.value)
    .sort((a, b) => b.score - a.score || a.path.split("/").length - b.path.split("/").length);
  const selected: { path: string; content: string }[] = [];
  let total = 0;
  for (const item of ranked) {
    // Include a wider cross-repository slice so the model can locate the real
    // owner when an issue points at an outdated or incorrect component.
    if (selected.length >= 8) break;
    if (total + item.content.length > 36000) continue;
    selected.push({ path: item.path, content: item.content });
    total += item.content.length;
  }
  return selected;
}

export async function createCombinedIssuePullRequest(fullName: string, issueNumbers: number[], onProgress?: ProgressCallback) {
  const progress = (issue: number, stage: string, message: string) => onProgress?.({ issue, stage, message });
  for (const number of issueNumbers) progress(number, "queued", "Waiting to be processed.");
  if (!issueNumbers.length || issueNumbers.length > 50) throw new Error("Select between 1 and 50 issues for one combined pull request.");
  const [repo, issues, discussions] = await Promise.all([
    githubFetch<any>("/repos/" + fullName),
    Promise.all(issueNumbers.map((number) => githubFetch<any>("/repos/" + fullName + "/issues/" + number))),
    Promise.all(issueNumbers.map((number) => inspectIssueDiscussion(fullName, number))),
  ]);
  const base = repo.default_branch;
  for (let i = 0; i < issues.length; i++) {
    progress(issues[i].number, "validating", "Checking issue status and duplicate pull requests.");
    const issue = issues[i];
    if (issue.pull_request || issue.state !== "open") throw new Error("Issue #" + issue.number + " is no longer an open issue.");
    if (discussions[i]?.linkedPullRequest) throw new Error("Issue #" + issue.number + " already has a linked pull request. Refresh the scan first.");
    if (issue.locked) throw new Error("Issue #" + issue.number + " has a locked conversation.");
  }
  const ref = await githubFetch<any>("/repos/" + fullName + "/git/ref/heads/" + encodeURIComponent(base).replaceAll("%2F", "/"));
  const commit = await githubFetch<any>("/repos/" + fullName + "/git/commits/" + ref.object.sha);
  const tree = await githubFetch<any>("/repos/" + fullName + "/git/trees/" + commit.tree.sha + "?recursive=1");
  if (tree.truncated) throw new Error("Repository tree is too large to safely scan in one pass.");
  const orderedIssues = issues;
  const instructions = await loadRepositoryInstructions(fullName, tree.tree || []);
  const issueResults: CombinedIssueResult[] = [];
  const combined = new Map<string, { content: string; issue: number }>();

  // Bounded parallelism reduces latency without flooding the free model provider.
  // Every selected issue receives a result, even when its model call fails.
  for (let start = 0; start < orderedIssues.length; start += 3) {
    const batch = orderedIssues.slice(start, start + 3);
    const batchResults = await Promise.allSettled(batch.map(async (issue) => {
      progress(issue.number, "finding_files", "Searching repository files for the actual owner of the requested behavior.");
      const index = issues.findIndex((item) => item.number === issue.number);
      const files = await readIssueFiles(fullName, tree.tree || [], issue);
      if (!files.length) throw new Error("No suitable source files could be read from the repository.");
      const discussion = discussions[index];
      progress(issue.number, "writing_fix", "The AI is generating a fix. If its response is malformed or cannot be applied, AutoIssue will try one correction without repeating repository discovery.");
      const proposal = await proposeFix(issue, files, { repository: fullName, discussion: discussion?.comments || [], timeline: discussion?.timeline || [], repositoryInstructions: instructions, onProgress: (stage, message) => progress(issue.number, stage, message) });
      return { issue, files, proposal };
    }));
    for (let i = 0; i < batchResults.length; i++) {
      const outcome = batchResults[i];
      const issue = batch[i];
      if (outcome.status === "rejected") {
        const reason = outcome.reason instanceof Error ? outcome.reason.message : "The issue could not be fixed by the model.";
        progress(issue.number, "needs_attention", reason);
        issueResults.push({ issue: issue.number, status: "needs_attention", plan: [], reason });
        continue;
      }
      const proposal = outcome.value.proposal;
      if (proposal.skip) {
        progress(issue.number, "needs_attention", proposal.reason || "The issue needs human review.");
        issueResults.push({ issue: issue.number, status: "needs_attention", plan: cleanAiPlan(proposal.plan), reason: cleanAiText(proposal.reason, "The issue needs human review.") });
        continue;
      }
      const allowed = new Map(outcome.value.files.map((file) => [file.path, file.content]));
      const staged = new Map<string, string>();
      let conflict = "";
      for (const change of proposal.changes) {
        if (!validPath(change.path) || !allowed.has(change.path)) { conflict = "The proposal targeted an unapproved or unseen file: " + change.path; break; }
        if (typeof change.content !== "string" || change.content.length > 80000 || change.content.includes("\u0000") || change.content === allowed.get(change.path)) { conflict = "The proposal contained invalid or unchanged content for " + change.path + "."; break; }
        const existing = combined.get(change.path);
        if (existing && existing.content !== change.content) { conflict = "Its proposed edit conflicts with issue #" + existing.issue + " in " + change.path + "."; break; }
        staged.set(change.path, change.content);
      }
      if (conflict) { progress(issue.number, "needs_attention", conflict); issueResults.push({ issue: issue.number, status: "needs_attention", plan: proposal.plan?.length ? proposal.plan : ([]), reason: conflict }); continue; }
      for (const [path, content] of staged) combined.set(path, { content, issue: issue.number });
      progress(issue.number, "ready_for_pr", "Safe changes prepared; waiting for the combined pull request.");
      issueResults.push({ issue: issue.number, status: "created", summary: cleanAiText(proposal.summary, `Implemented a fix for issue #${issue.number}.`), plan: cleanAiPlan(proposal.plan) });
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
  for (const item of completed) progress(item.issue, "saving_changes", "Saving the completed fixes to a new branch.");
  const published = await publishIssueChanges({
    fullName, repo, base, baseSha: ref.object.sha, baseTreeSha: commit.tree.sha, branch,
    title: "Fix " + completed.length + " of " + issues.length + " selected issue(s): " + issues.map((issue) => "#" + issue.number).join(", "),
    body, changes, issueNumbers: completed.map((item) => item.issue),
  });
  for (const item of completed) progress(item.issue, "completed", "Included in the combined pull request.");
  for (const item of needsAttention) progress(item.issue, "needs_attention", item.reason || "Needs human attention.");
  return { status: "created", ...published, includedIssues: completed.map((item) => item.issue), needsAttention: needsAttention.map((item) => ({ issue: item.issue, reason: item.reason, plan: item.plan })), issueResults };
}


export async function prepareCombinedIssue(fullName: string, issueNumber: number, baseTreeSha: string, onProgress?: (stage: string, message: string) => Promise<void> | void) {
  const [issue, discussion, tree] = await Promise.all([
    githubFetch<any>("/repos/" + fullName + "/issues/" + issueNumber),
    inspectIssueDiscussion(fullName, issueNumber),
    githubFetch<any>("/repos/" + fullName + "/git/trees/" + baseTreeSha + "?recursive=1"),
  ]);
  if (tree.truncated) throw new Error("Repository tree is too large to safely scan in one pass.");
  if (issue.pull_request || issue.state !== "open" || issue.locked) throw new Error("Issue #" + issueNumber + " is no longer an eligible open issue.");
  if (discussion.linkedPullRequest) throw new Error("Issue #" + issueNumber + " already has a linked pull request.");
  const instructions = await loadRepositoryInstructions(fullName, tree.tree || []);
  const files = await readIssueFiles(fullName, tree.tree || [], issue);
  if (!files.length) throw new Error("No suitable source files could be read from the repository.");
  await onProgress?.("writing_fix", "Generating a best-effort code change with the fixed coding model (one short attempt).");
  const proposal = await proposeFix(issue, files, { repository: fullName, discussion: discussion.comments || [], timeline: discussion.timeline || [], repositoryInstructions: instructions, onProgress: async (stage, message) => { await onProgress?.(stage, message); } });
  if (proposal.skip) return { issueResult: { issue: issueNumber, status: "needs_attention" as const, plan: proposal.plan || [], reason: proposal.reason || "The issue needs human review." }, changes: [] as {path:string;content:string;issue:number}[] };
  const allowed = new Map(files.map((file) => [file.path, file.content]));
  const staged = new Map<string, string>();
  for (const change of proposal.changes || []) {
    if (!validPath(change.path) || !allowed.has(change.path)) throw new Error("The proposal targeted an unapproved or unseen file: " + change.path);
    if (typeof change.content !== "string" || change.content.length > 80000 || change.content.includes("\u0000") || change.content === allowed.get(change.path)) {
      throw new Error("The proposal contained invalid or unchanged content for " + change.path + ".");
    }
    staged.set(change.path, change.content);
  }
  if (!staged.size) throw new Error("The model did not produce a file change.");
  return {
    issueResult: { issue: issueNumber, status: "created" as const, summary: cleanAiText(proposal.summary, `Implemented a fix for issue #${issueNumber}.`), plan: cleanAiPlan(proposal.plan) },
    changes: [...staged.entries()].map(([path, content]) => ({ path, content, issue: issueNumber })),
  };
}

export async function publishPreparedCombinedBatch(args: {
  fullName: string; issueNumbers: number[]; base: string; baseSha: string; baseTreeSha: string; jobId: string;
  issueResults: CombinedIssueResult[]; changes: {path:string;content:string;issue:number}[];
}) {
  const { fullName, issueNumbers, base, baseSha, baseTreeSha, jobId, issueResults, changes } = args;
  const selectedIssueNumbers = [...new Set(issueNumbers)];
  const completed = issueResults.filter((item) => item.status === "created");
  const needsAttention = issueResults.filter((item) => item.status === "needs_attention");
  if (!changes.length) return { status: "needs_attention", reason: "No selected issue produced a safe file change.", issueResults, includedIssues: [] };
  const repo = await githubFetch<any>("/repos/" + fullName);
  const combined = new Map<string, {content:string;issue:number}>();
  for (const change of changes) {
    const previous = combined.get(change.path);
    if (previous && previous.content !== change.content) throw new Error("Conflicting saved changes for " + change.path + " from issues #" + previous.issue + " and #" + change.issue + ".");
    combined.set(change.path, { content: change.content, issue: change.issue });
  }
  const branch = "autoissue/batch-" + jobId.replaceAll("-", "").slice(0, 16);
  const finalChanges = [...combined.entries()].map(([path, value]) => ({ path, content: value.content }));
  const closes = completed.map((item) => "Closes #" + item.issue).join("\n");
  const report = issueResults.map((item) => item.status === "created"
    ? "- [x] #" + item.issue + ": " + (item.summary || "Implemented") + "\n  - Tasks: " + (item.plan.join("; ") || "Implementation completed")
    : "- [ ] #" + item.issue + ": NEEDS ATTENTION — " + (item.reason || "Blocked") + "\n  - Tasks: " + (item.plan.join("; ") || "Further investigation required")).join("\n");
  const body = "## Selected issue coverage\n" + report + "\n\n## Implemented issues\n" + completed.map((item) => "- #" + item.issue + ": " + (item.summary || "Implemented")).join("\n") + "\n\n" + closes + "\n\n---\n**Created by AutoIssue AI after your explicit approval.**\n\n- Every selected issue is accounted for above; unchecked items are not claimed as fixed.\n- Tests: not run (disabled by project policy)\n- Builds: not run (disabled by project policy)\n- Review the complete diff before merging. AutoIssue AI never merges pull requests.";
  const existingPulls = await githubFetch<any[]>("/repos/" + fullName + "/pulls?state=all&per_page=100");
  const existing = existingPulls.find((pr) => pr.head?.ref === branch && pr.base?.ref === base);
  if (existing) return { status: "created", pullRequestUrl: existing.html_url, pullRequestNumber: existing.number, branch,
    headRepository: existing.head?.repo?.full_name || fullName, usedFork: existing.head?.repo?.full_name?.toLowerCase() !== fullName.toLowerCase(),
    includedIssues: completed.map((item) => item.issue), needsAttention: needsAttention.map((item) => ({ issue: item.issue, reason: item.reason, plan: item.plan })), issueResults };
  const published = await publishIssueChanges({ fullName, repo, base, baseSha, baseTreeSha, branch,
    title: "Fix " + completed.length + " of " + issueNumbers.length + " selected issue(s): " + issueNumbers.map((n) => "#" + n).join(", "),
    body, changes: finalChanges, issueNumbers: completed.map((item) => item.issue) });
  return { status: "created", ...published, includedIssues: completed.map((item) => item.issue),
    needsAttention: needsAttention.map((item) => ({ issue: item.issue, reason: item.reason, plan: item.plan })), issueResults };
}
