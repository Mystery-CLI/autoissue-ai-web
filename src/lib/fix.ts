import { githubFetch, githubFetchAll } from "@/lib/github";
import { proposeFix } from "@/lib/agent";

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
export async function createIssuePullRequest(fullName: string, issueNumber: number) {
  const [repo, issue, pulls] = await Promise.all([
    githubFetch<any>(`/repos/${fullName}`),
    githubFetch<any>(`/repos/${fullName}/issues/${issueNumber}`),
    githubFetchAll<any>(`/repos/${fullName}/pulls?state=all`),
  ]);
  if (issue.pull_request) throw new Error("That number is a pull request, not an issue.");
  if (issue.state !== "open") throw new Error("This issue is no longer open.");
  const hasPr = pulls.some((p) => new RegExp(`(?:^|[^\\w])#${issueNumber}(?:\\b|$)`, "i").test(`${p.title}\n${p.body || ""}`));
  if (hasPr) throw new Error("A pull request already references this issue. Skipping to avoid duplicates.");
  const base = repo.default_branch;
  const ref = await githubFetch<any>(`/repos/${fullName}/git/ref/heads/${encodeURIComponent(base).replaceAll("%2F", "/")}`);
  const commit = await githubFetch<any>(`/repos/${fullName}/git/commits/${ref.object.sha}`);
  const tree = await githubFetch<any>(`/repos/${fullName}/git/trees/${commit.tree.sha}?recursive=1`);
  if (tree.truncated) throw new Error("Repository tree is too large to safely scan in one pass. Narrow the repository or try a smaller project.");
  const candidates = pickFiles(tree.tree || [], issue);
  const contents: { path: string; content: string }[] = [];
  for (const file of candidates) {
    if (file.size > 18000) continue;
    try {
      const blob = await githubFetch<any>(`/repos/${fullName}/git/blobs/${file.sha}`);
      if (blob.encoding !== "base64") continue;
      const text = Buffer.from(blob.content.replace(/\n/g, ""), "base64").toString("utf8");
      if (text.includes("\u0000") || text.length > 18000) continue;
      contents.push({ path: file.path, content: text });
    } catch { /* skip unreadable candidate */ }
    if (contents.length >= 12) break;
  }
  if (!contents.length) throw new Error("No suitable source files could be read. AutoIssue will not guess a fix.");
  const proposal = await proposeFix(issue, contents);
  if (proposal.skip) return { status: "skipped", reason: proposal.reason };
  const allowed = new Map(contents.map((f) => [f.path, f.content]));
  const changes = proposal.changes;
  for (const change of changes) {
    if (!validPath(change.path) || !allowed.has(change.path)) throw new Error(`The proposed change targets an unapproved or unseen file: ${change.path}`);
    if (typeof change.content !== "string" || change.content.length > 40000 || change.content.includes("\u0000")) throw new Error(`Invalid proposed file content: ${change.path}`);
    if (change.content === allowed.get(change.path)) throw new Error(`No actual change was proposed for ${change.path}.`);
  }
  const branch = `autoissue/issue-${issueNumber}`;
  try {
    await githubFetch(`/repos/${fullName}/git/ref/heads/${branch}`);
    throw new Error(`Branch ${branch} already exists. Review it before trying again.`);
  } catch (e: any) {
    const message = String(e?.message || e);
    if (message.includes("already exists")) throw e;
    if (!message.includes("Not Found")) throw e;
  }
  const blobs = await Promise.all(changes.map(async (c) => {
    const blob = await githubFetch<any>(`/repos/${fullName}/git/blobs`, { method: "POST", body: JSON.stringify({ content: c.content, encoding: "utf-8" }) });
    return { path: c.path, mode: "100644", type: "blob", sha: blob.sha };
  }));
  const newTree = await githubFetch<any>(`/repos/${fullName}/git/trees`, { method: "POST", body: JSON.stringify({ base_tree: commit.tree.sha, tree: blobs }) });
  const newCommit = await githubFetch<any>(`/repos/${fullName}/git/commits`, { method: "POST", body: JSON.stringify({ message: `Fix #${issueNumber}: ${proposal.summary}`.slice(0, 120), tree: newTree.sha, parents: [ref.object.sha] }) });
  await githubFetch(`/repos/${fullName}/git/refs`, { method: "POST", body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: newCommit.sha }) });
  try {
    const pr = await githubFetch<any>(`/repos/${fullName}/pulls`, { method: "POST", body: JSON.stringify({ title: `Fix #${issueNumber}: ${issue.title}`.slice(0, 250), head: branch, base, body: `## Summary\n${proposal.summary}\n\nCloses #${issueNumber}\n\n---\n**Created by AutoIssue AI after your batch approval.**\n\n- Tests: not run (disabled by project policy)\n- Builds: not run (disabled by project policy)\n- Please review the complete diff before merging. AutoIssue AI never merges pull requests.` }) });
    return { status: "created", pullRequestUrl: pr.html_url, pullRequestNumber: pr.number, summary: proposal.summary, changedFiles: changes.map((c) => c.path) };
  } catch (error) { throw new Error(`Branch ${branch} was pushed, but GitHub could not create the PR: ${error instanceof Error ? error.message : "unknown error"}. Open the branch and create the PR manually.`); }
}
