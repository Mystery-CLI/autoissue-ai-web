import { githubFetch, githubFetchAll } from "@/lib/github";

type Change = { path: string; content: string };

export async function inspectIssueDiscussion(fullName: string, issueNumber: number) {
  const [comments, timeline] = await Promise.all([
    githubFetchAll<any>(`/repos/${fullName}/issues/${issueNumber}/comments`),
    githubFetchAll<any>(`/repos/${fullName}/issues/${issueNumber}/timeline`),
  ]);
  // Only an actual timeline cross-reference to an OPEN PR is a duplicate.
  // Closed or merged PRs must not permanently block a later legitimate fix.
  const linkedPullRequest = timeline.some((event) =>
    event.event === "cross-referenced" &&
    Boolean(event.source?.issue?.pull_request) &&
    event.source?.issue?.state === "open"
  );
  return {
    linkedPullRequest,
    comments: comments.slice(-12).map((comment) => ({
      author: comment.user?.login || "unknown",
      createdAt: comment.created_at,
      body: String(comment.body || "").slice(0, 1500),
    })),
    timeline: timeline.slice(-20).map((event) => ({
      event: event.event,
      commitId: event.commit_id || null,
      label: event.label?.name || null,
      sourceTitle: event.source?.issue?.title || null,
      sourceUrl: event.source?.issue?.html_url || null,
      isPullRequest: Boolean(event.source?.issue?.pull_request),
    })),
  };
}

export async function loadRepositoryInstructions(fullName: string, tree: any[]) {
  const paths = new Set(["AGENTS.md", "CONTRIBUTING.md", "README.md", ".github/CONTRIBUTING.md", ".github/AGENTS.md"]);
  const entries = new Map<string, any>(tree.filter((item) => item.type === "blob").map((item) => [item.path, item] as [string, any]));
  // Include directory-specific agent instructions for directories likely to contain source files.
  for (const item of tree) {
    if (item.type !== "blob" || !/\.(py|js|jsx|ts|tsx|go|rs|java|cs|php|rb|swift|kt)$/i.test(item.path)) continue;
    const parts = item.path.split("/");
    for (let i = 1; i < parts.length; i++) paths.add([...parts.slice(0, i), "AGENTS.md"].join("/"));
  }
  const result: { path: string; content: string }[] = [];
  let totalCharacters = 0;
  for (const path of paths) {
    const entry = entries.get(path);
    if (!entry || entry.size > 8000 || totalCharacters >= 24000) continue;
    try {
      const blob = await githubFetch<any>(`/repos/${fullName}/git/blobs/${entry.sha}`);
      if (blob.encoding !== "base64") continue;
      const content = Buffer.from(String(blob.content).replace(/\n/g, ""), "base64").toString("utf8");
      if (!content.includes("\u0000") && content.length <= 8000 && totalCharacters + content.length <= 24000) { result.push({ path, content }); totalCharacters += content.length; }
    } catch { /* An unreadable instruction file makes the agent more conservative, not less. */ }
    if (result.length >= 6 || totalCharacters >= 24000) break;
  }
  return result;
}

export async function assertIssuesStillEligible(fullName: string, issueNumbers: number[]) {
  const user = await githubFetch<any>("/user");
  for (const number of issueNumbers) {
    const [issue, timeline] = await Promise.all([
      githubFetch<any>(`/repos/${fullName}/issues/${number}`),
      githubFetchAll<any>(`/repos/${fullName}/issues/${number}/timeline`),
    ]);
    if (issue.pull_request || issue.state !== "open" || issue.locked) {
      throw new Error(`Issue #${number} is no longer an eligible open issue. Nothing was published.`);
    }
    if (!issue.assignees?.some((assignee: any) => assignee.login?.toLowerCase() === user.login?.toLowerCase())) {
      throw new Error(`Issue #${number} is no longer assigned to the connected GitHub user. Nothing was published.`);
    }
    const timelineLinked = timeline.some((event) =>
      event.event === "cross-referenced" &&
      Boolean(event.source?.issue?.pull_request) &&
      event.source?.issue?.state === "open"
    );
    if (timelineLinked) throw new Error(`Issue #${number} now has an open, GitHub-linked pull request. Nothing was published.`);
  }
}

async function currentBranchSha(fullName: string, branch: string) {
  const encoded = encodeURIComponent(branch).replaceAll("%2F", "/");
  const ref = await githubFetch<any>(`/repos/${fullName}/git/ref/heads/${encoded}`);
  return String(ref.object?.sha || "");
}

async function selectWritableRepository(fullName: string, repo: any, base: string, baseSha: string) {
  if (repo.archived || repo.disabled) throw new Error("This repository is archived or disabled; AutoIssue will not modify it.");
  if (repo.permissions?.pull !== true) throw new Error("The connected GitHub account cannot read this repository.");
  if (repo.permissions?.push === true) {
    return { fullName, isFork: false, owner: repo.owner?.login || fullName.split("/")[0] };
  }

  const user = await githubFetch<any>("/user");
  const forkFullName = `${user.login}/${repo.name}`;
  let fork: any;
  try {
    fork = await githubFetch<any>(`/repos/${forkFullName}`);
  } catch (error) {
    if (!String(error instanceof Error ? error.message : error).toLowerCase().includes("not found")) {
      throw new Error(`Cannot inspect your fork ${forkFullName}: ${error instanceof Error ? error.message : "GitHub error"}`);
    }
  }
  if (!fork) {
    try {
      fork = await githubFetch<any>(`/repos/${fullName}/forks`, { method: "POST", body: JSON.stringify({}) });
    } catch (error) {
      throw new Error(`You cannot push to the original repository and GitHub would not create a fork. Check organization fork policies and OAuth permissions. Details: ${error instanceof Error ? error.message : "GitHub error"}`);
    }
    // GitHub may finish creating a fork asynchronously.
    for (let attempt = 0; attempt < 10; attempt++) {
      try {
        fork = await githubFetch<any>(`/repos/${forkFullName}`);
        break;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }
  if (!fork || fork.full_name?.toLowerCase() !== forkFullName.toLowerCase()) {
    throw new Error("GitHub did not make your fork available in time. No branch or pull request was created; try again later.");
  }
  if (fork.parent?.full_name?.toLowerCase() !== fullName.toLowerCase()) {
    throw new Error("A repository with the expected fork name exists but is not a fork of the selected repository. AutoIssue stopped.");
  }
  if (fork.permissions?.push !== true) throw new Error("Your fork exists, but your connected account does not have permission to push to it.");
  const forkBaseSha = await currentBranchSha(forkFullName, base);
  if (forkBaseSha !== baseSha) {
    throw new Error(`Your fork's ${base} branch is not synchronized with the source repository. Update your fork, rescan, and approve again. AutoIssue will not build a fix on a stale fork.`);
  }
  return { fullName: forkFullName, isFork: true, owner: user.login };
}

export async function publishIssueChanges(args: {
  fullName: string; repo: any; base: string; baseSha: string; baseTreeSha: string;
  branch: string; title: string; body: string; changes: Change[]; issueNumbers: number[];
}) {
  const { fullName, repo, base, baseSha, baseTreeSha, branch, title, body, changes, issueNumbers } = args;
  await assertIssuesStillEligible(fullName, issueNumbers);
  const target = await selectWritableRepository(fullName, repo, base, baseSha);
  if (await currentBranchSha(fullName, base) !== baseSha) {
    throw new Error("The source default branch changed while AutoIssue was preparing the fix. Nothing was published; rescan and approve again.");
  }
  try {
    await currentBranchSha(target.fullName, branch);
    throw new Error(`Branch ${branch} already exists in ${target.fullName}. Review it before retrying.`);
  } catch (error) {
    if (String(error instanceof Error ? error.message : error).includes("already exists")) throw error;
    if (!String(error instanceof Error ? error.message : error).toLowerCase().includes("not found")) throw error;
  }

  const blobs = await Promise.all(changes.map(async (change) => {
    const blob = await githubFetch<any>(`/repos/${target.fullName}/git/blobs`, {
      method: "POST", body: JSON.stringify({ content: change.content, encoding: "utf-8" }),
    });
    return { path: change.path, mode: "100644", type: "blob", sha: blob.sha };
  }));
  const tree = await githubFetch<any>(`/repos/${target.fullName}/git/trees`, {
    method: "POST", body: JSON.stringify({ base_tree: baseTreeSha, tree: blobs }),
  });
  const commit = await githubFetch<any>(`/repos/${target.fullName}/git/commits`, {
    method: "POST", body: JSON.stringify({ message: title.slice(0, 120), tree: tree.sha, parents: [baseSha] }),
  });

  // This is the API equivalent of refreshing/pulling the upstream branch before publishing.
  if (await currentBranchSha(fullName, base) !== baseSha) {
    throw new Error("The source default branch advanced during fix generation. AutoIssue discarded the unpublished commit; rescan and approve again.");
  }
  await githubFetch(`/repos/${target.fullName}/git/refs`, {
    method: "POST", body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: commit.sha }),
  });

  if (await currentBranchSha(fullName, base) !== baseSha) {
    await githubFetch(`/repos/${target.fullName}/git/refs/heads/${encodeURIComponent(branch).replaceAll("%2F", "/")}`, { method: "DELETE" }).catch(() => null);
    throw new Error("The source default branch changed just before pull-request creation. AutoIssue removed its branch and stopped; rescan and approve again.");
  }
  try {
    await assertIssuesStillEligible(fullName, issueNumbers);
  } catch (error) {
    await githubFetch(`/repos/${target.fullName}/git/refs/heads/${encodeURIComponent(branch).replaceAll("%2F", "/")}`, { method: "DELETE" }).catch(() => null);
    throw error;
  }

  if (await currentBranchSha(fullName, base) !== baseSha) {
    await githubFetch(`/repos/${target.fullName}/git/refs/heads/${encodeURIComponent(branch).replaceAll("%2F", "/")}`, { method: "DELETE" }).catch(() => null);
    throw new Error("The source default branch advanced during final eligibility checks. AutoIssue removed its branch and stopped; rescan and approve again.");
  }

  try {
    const head = target.isFork ? `${target.owner}:${branch}` : branch;
    const pr = await githubFetch<any>(`/repos/${fullName}/pulls`, {
      method: "POST",
      body: JSON.stringify({
        title, head, base, body,
        ...(target.isFork ? { head_repo: target.fullName } : {}),
        maintainer_can_modify: false,
      }),
    });
    return { pullRequestUrl: pr.html_url, pullRequestNumber: pr.number, branch, headRepository: target.fullName, usedFork: target.isFork };
  } catch (error) {
    throw new Error(`Branch ${branch} was created in ${target.fullName}, but GitHub could not open the pull request: ${error instanceof Error ? error.message : "unknown error"}. No merge was attempted; inspect the branch before retrying.`);
  }
}
