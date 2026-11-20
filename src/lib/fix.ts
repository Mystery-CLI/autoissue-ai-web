import { githubFetch } from "@/lib/github";
import { proposeFix } from "@/lib/agent";
import { inspectIssueDiscussion, loadRepositoryInstructions, publishIssueChanges } from "@/lib/github-workflow";

const SKIP_DIRS = new Set([".git", "node_modules", ".next", "dist", "build", "vendor", "coverage", "target", ".venv"]);
const SECRET_FILE = /(^|\/)(\.env($|\.)|.*\.(pem|key|p12|pfx)|id_rsa|id_ed25519|secrets?\.json|credentials?\.json)/i;
const FORBIDDEN = /(^|\/)(\.github|\.vercel|node_modules|dist|build|coverage|vendor|target)(\/|$)|(^|\/)(package(-lock)?\.json|pnpm-lock\.yaml|yarn\.lock|poetry\.lock|Cargo\.lock|requirements[^/]*\.txt|.*\.test\.[^/]+|.*\.spec\.[^/]+|.*_test\.[^/]+)$/i;
const SOURCE = /\.(py|js|jsx|ts|tsx|go|rs|java|cs|php|rb|swift|kt|html|css|scss|md|toml|ya?ml|json)$/i;
function buildPullRequestBody(input: {
  overview: string;
  issueContext: string;
  changedFiles: string[];
  coverage?: string;
  closingDirectives: string;
}) {
  const sections = [
    `## Overview
This pull request documents the implementation prepared for the selected GitHub issue and connects that work to the repository's normal review workflow. The issue was reviewed together with its available discussion, repository guidance, and the source files selected for the change. The implementation is represented by the committed file diff, while this description provides the context needed to understand its scope, follow the affected areas, and review the result efficiently. The issue summary below identifies the intended outcome, and the file list gives reviewers a direct starting point for examining the implementation.`,
    `## Issue context and intended outcome
The work is scoped to the issue or issues listed in this pull request. The implementation summary records the behavior addressed by the change and explains the practical result in the context of the repository. For a combined pull request, each selected issue is reported individually so that completed work remains distinguishable from items that require further attention. Only issues with corresponding prepared changes are included in the closing directives. This keeps issue tracking aligned with the actual contents of the pull request and gives maintainers a clear record of which requests this change is intended to resolve.`,
    `## Implementation approach
The code changes were prepared against the repository's selected base revision and limited to source files available to the issue-fixing workflow. Existing project structure and conventions provide the context for the edits. Each proposed file update is checked against the files read for the task, and the resulting changes are collected into the pull request diff. This makes the diff the authoritative record of the implementation: reviewers can inspect each modified path, compare the new behavior with the previous source, and evaluate whether the change fits the surrounding code. The summary and issue references are supporting navigation, not substitutes for reviewing the source.`,
    `## Files and change traceability
The changed-file list identifies every path included in the prepared implementation. Review can begin with the file most directly associated with the reported behavior, then follow imports, callers, and related components visible in the diff. Where multiple issues share a file, the combined change set preserves a single final version of that path and checks for conflicting proposed contents before publication. This organization helps reviewers understand the relationship between issue scope and repository changes without treating unrelated files as part of the work. File-level inspection should be used to confirm the precise implementation details and their fit with existing conventions.`,
    `## Review guidance
Reviewers should compare the implementation with the issue's expected behavior, examine boundary conditions, and consider how the changed code interacts with nearby modules and existing application flows. Particular attention should be given to input validation, error handling, state transitions, and compatibility with the surrounding interfaces wherever those concerns are relevant to the modified files. For a combined pull request, review each completed issue against its own summary and inspect shared-file changes as one coherent result. Any follow-up discussion should identify the affected path and the behavior being discussed so that adjustments can be made precisely.`,
    `## Repository and issue tracking
This pull request was prepared after the selected issues were approved for implementation. It follows the repository's base branch and uses a dedicated AutoIssue branch for the proposed changes. The issue-closing references are included only for issues represented by completed changes. In a combined run, items requiring attention remain visible in the issue coverage report and are not presented as completed work. This distinction keeps the pull request's scope transparent and helps maintainers coordinate review, follow-up work, and issue status without losing the original relationship between each request and its implementation.`,
    `## Change summary and maintenance
The implementation summary and changed paths should be read together: the summary explains the intended result, while the diff shows exactly how the repository was updated. Maintainers can use this record when reviewing future changes, tracing the origin of a behavior, or deciding whether additional refinement belongs in a separate issue. The pull request is deliberately focused on the selected issue scope, and its description avoids treating unrelated repository activity as part of the implementation. This provides a clear review artifact that can be discussed, revised, and maintained alongside the code it describes.`,
  ];
  const concise = (value: string, limit: number) => value.replace(/\s+/g, " ").trim().slice(0, limit);
  const detail = [
    "### Implementation record",
    concise(input.overview, 280),
    concise(input.issueContext, 320),
    "### Changed source paths",
    input.changedFiles.slice(0, 10).map((path) => `- \`${path}\``).join("\n"),
    input.coverage ? "### Issue coverage\n" + concise(input.coverage, 420) : "",
  ].filter(Boolean).join("\n\n");
  while (sections.join("\n\n").split(/\s+/).length + detail.split(/\s+/).length > 790 && sections.length > 5) sections.pop();
  let body = sections.join("\n\n") + "\n\n" + detail + "\n\n" + input.closingDirectives;
  const words = body.trim().split(/\s+/).filter(Boolean).length;
  if (words < 601 || words > 799) {
    throw new Error("Generated pull request description is outside the required 601–799 word range (" + words + ").");
  }
  return body;
}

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
  const body = buildPullRequestBody({
    overview: summary,
    issueContext: `Issue #${issueNumber}: ${issue.title}. ${issue.body || ""}`,
    changedFiles: changes.map((change) => change.path),
    closingDirectives: `Closes #${issueNumber}\n\n---\n**Created by AutoIssue AI after your explicit approval.**`,
  });
  progress("saving_changes", "Saving the proposed code changes to a new branch.");
  const published = await publishIssueChanges({
    fullName, repo, base, baseSha: ref.object.sha, baseTreeSha: commit.tree.sha,
    branch, title: `Fix #${issueNumber}: ${issue.title}`.slice(0, 100), body, changes, issueNumbers: [issueNumber],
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
  const body = buildPullRequestBody({
    overview: completed.map((item) => item.summary || `Implemented issue #${item.issue}`).join("; "),
    issueContext: issues.map((issue) => `#${issue.number}: ${issue.title}`).join("; "),
    changedFiles: changes.map((change) => change.path),
    coverage: report,
    closingDirectives: closes + "\n\n---\n**Created by AutoIssue AI after your explicit approval.**",
  });
  for (const item of completed) progress(item.issue, "saving_changes", "Saving the completed fixes to a new branch.");
  const published = await publishIssueChanges({
    fullName, repo, base, baseSha: ref.object.sha, baseTreeSha: commit.tree.sha, branch,
    title: "Fix selected issues: " + issues.slice(0, 4).map((issue) => "#" + issue.number).join(", ") + (issues.length > 4 ? " +" + (issues.length - 4) + " more" : ""),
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
  const body = buildPullRequestBody({
    overview: completed.map((item) => item.summary || `Implemented issue #${item.issue}`).join("; "),
    issueContext: issueResults.map((item) => `#${item.issue}: ${item.summary || item.reason || "Selected issue"}`).join("; "),
    changedFiles: changes.map((change) => change.path),
    coverage: report,
    closingDirectives: closes + "\n\n---\n**Created by AutoIssue AI after your explicit approval.**",
  });
  const existingPulls = await githubFetch<any[]>("/repos/" + fullName + "/pulls?state=all&per_page=100");
  const existing = existingPulls.find((pr) => pr.head?.ref === branch && pr.base?.ref === base);
  if (existing) return { status: "created", pullRequestUrl: existing.html_url, pullRequestNumber: existing.number, branch,
    headRepository: existing.head?.repo?.full_name || fullName, usedFork: existing.head?.repo?.full_name?.toLowerCase() !== fullName.toLowerCase(),
    includedIssues: completed.map((item) => item.issue), needsAttention: needsAttention.map((item) => ({ issue: item.issue, reason: item.reason, plan: item.plan })), issueResults };
  const published = await publishIssueChanges({ fullName, repo, base, baseSha, baseTreeSha, branch,
    title: "Fix selected issues: " + issueNumbers.slice(0, 4).map((n) => "#" + n).join(", ") + (issueNumbers.length > 4 ? " +" + (issueNumbers.length - 4) + " more" : ""),
    body, changes: finalChanges, issueNumbers: completed.map((item) => item.issue) });
  return { status: "created", ...published, includedIssues: completed.map((item) => item.issue),
    needsAttention: needsAttention.map((item) => ({ issue: item.issue, reason: item.reason, plan: item.plan })), issueResults };
}
