import { db } from "@/lib/db";
import { githubFetch } from "@/lib/github";
import { prepareCombinedIssue, publishPreparedCombinedBatch } from "@/lib/fix";
import { batchJobsTable } from "@/lib/tables";

export type BatchJob = {
  id: string; github_id: number; repository: string; issue_numbers: number[];
  base_branch: string; base_sha: string; base_tree_sha: string; current_index: number;
  status: string; progress: any[]; issue_results: any[]; changes: any[]; result: any; error: string | null;
};

export async function startCombinedJob(githubId: number, repository: string, issueNumbers: number[]) {
  const repo = await githubFetch<any>("/repos/" + repository);
  const base = repo.default_branch;
  const ref = await githubFetch<any>("/repos/" + repository + "/git/ref/heads/" + encodeURIComponent(base).replaceAll("%2F", "/"));
  const commit = await githubFetch<any>("/repos/" + repository + "/git/commits/" + ref.object.sha);
  const tree = await githubFetch<any>("/repos/" + repository + "/git/trees/" + commit.tree.sha);
  if (tree.truncated) throw new Error("Repository tree is too large to safely scan in one pass.");
  const progress = issueNumbers.map((issue) => ({ issue, stage: "queued", message: "Waiting to be processed." }));
  const { data, error } = await db.from(batchJobsTable()).insert({
    github_id: githubId, repository, issue_numbers: issueNumbers, base_branch: base,
    base_sha: ref.object.sha, base_tree_sha: commit.tree.sha, progress, status: "running",
  }).select("*").single();
  if (error || !data) throw new Error("Could not save the combined job. " + (error?.message || ""));
  return data as BatchJob;
}

export async function processNextCombinedIssue(job: BatchJob) {
  if (job.status !== "running") return job;
  if (job.current_index >= job.issue_numbers.length) return job;
  const index = job.current_index;
  const issueNumber = job.issue_numbers[index];
  const progress = [...(job.progress || [])];
  const setProgress = (stage: string, message: string) => {
    const existingIndex = progress.findIndex((item: any) => item.issue === issueNumber);
    const next = { issue: issueNumber, stage, message };
    if (existingIndex >= 0) progress[existingIndex] = next;
    else progress.push(next);
  };
  const results = [...(job.issue_results || [])];
  const previousResultIndex = results.findIndex((item: any) => item.issue === issueNumber);
  const previousAttempts = Number(previousResultIndex >= 0 ? results[previousResultIndex].attempts || 0 : 0);
  const changes = [...(job.changes || [])];
  const saveIssueResult = (result: any) => {
    const existingIndex = results.findIndex((item: any) => item.issue === issueNumber);
    if (existingIndex >= 0) results[existingIndex] = result;
    else results.push(result);
  };
  const nextIssueNumbers = [...job.issue_numbers];
  const persistProgress = async (stage: string, message: string) => {
    setProgress(stage, message);
    const { error } = await db.from(batchJobsTable()).update({ progress, updated_at: new Date().toISOString() })
      .eq("id", job.id).eq("github_id", job.github_id).eq("current_index", index).eq("status", "running");
    if (error) throw new Error("Could not save live issue progress: " + error.message);
  };
  try {
    await persistProgress(
      previousAttempts > 0 ? "retrying" : "validating",
      previousAttempts > 0 ? "Retrying this issue after a temporary AI/provider failure." : "Checking issue status and existing pull requests.",
    );
    await persistProgress(
      previousAttempts > 0 ? "retrying" : "finding_files",
      previousAttempts > 0 ? "Retrying this issue: searching the repository again." : "Finding the few source files relevant to this issue.",
    );
    const prepared = await prepareCombinedIssue(job.repository, issueNumber, job.base_tree_sha, persistProgress);
    if (prepared.issueResult.status === "needs_attention") {
      const reason = prepared.issueResult.reason || "Needs attention.";
      if (/AI could not make a practical change|could not make.*code change|did not produce.*change/i.test(reason) && previousAttempts < 1) {
        saveIssueResult({ ...prepared.issueResult, attempts: 1, retrying: true });
        nextIssueNumbers.push(issueNumber);
        setProgress("retrying", "The first AI attempt did not produce a code change. AutoIssue will try this issue once more after the other selected issues.");
      } else {
        saveIssueResult(prepared.issueResult);
        setProgress("needs_attention", reason);
      }
    } else {
      const conflict = prepared.changes.find((change: any) => {
        const previous = changes.find((item: any) => item.path === change.path);
        return previous && previous.content !== change.content;
      });
      if (conflict) {
        const reason = "Conflicting proposed edit in " + conflict.path + " with an earlier selected issue.";
        saveIssueResult({ issue: issueNumber, status: "needs_attention", plan: prepared.issueResult.plan || [], reason });
        setProgress("needs_attention", reason);
      } else {
        changes.push(...prepared.changes.filter((change: any) => !changes.some((item: any) => item.path === change.path)));
        saveIssueResult(prepared.issueResult);
        setProgress("ready_for_pr", "Safe changes saved; waiting for the combined pull request.");
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : "This issue could not be processed.";
    const temporaryProviderFailure = /timeout|timed out|abort|rate.?limit|\\b429\\b|\\b502\\b|\\b503\\b|\\b504\\b|temporarily unavailable|overloaded|connection|network|fetch failed|AI provider|AI did not|model response|usable code change|code edits|actual code change|invalid file change/i.test(reason);
    if (temporaryProviderFailure && previousAttempts < 1) {
      // Give the other selected issues their turn first, then retry this issue
      // once. The existing result row is replaced by the retry result later.
      saveIssueResult({ issue: issueNumber, status: "needs_attention", plan: [], reason, attempts: 1, retrying: true });
      nextIssueNumbers.push(issueNumber);
      setProgress("retrying", "Temporary AI/provider failure. AutoIssue will finish the other selected issues, then try this issue once more.");
    } else {
      saveIssueResult({ issue: issueNumber, status: "needs_attention", plan: [], reason, attempts: previousAttempts + 1 });
      setProgress("needs_attention", previousAttempts > 0
        ? "The automatic retry also failed: " + reason
        : reason);
    }
  }
  const nextIndex = index + 1;
  const status = nextIndex >= nextIssueNumbers.length ? "finalizing" : "running";
  const { data, error } = await db.from(batchJobsTable()).update({
    issue_numbers: nextIssueNumbers, current_index: nextIndex, issue_results: results, changes, progress, status, updated_at: new Date().toISOString(),
  }).eq("id", job.id).eq("github_id", job.github_id).eq("current_index", index).select("*").maybeSingle();
  if (error) throw new Error("Could not save issue progress: " + error.message);
  if (!data) throw new Error("This batch is already being advanced by another request. Refresh its progress.");
  return data as BatchJob;
}

export async function finalizeCombinedJob(job: BatchJob) {
  if (job.status === "completed" && job.result) return job.result;
  if (job.current_index < job.issue_numbers.length) throw new Error("The selected issues are not all processed yet.");
  const preparingProgress = (job.progress || []).map((item: any) => item.stage === "ready_for_pr"
    ? { ...item, stage: "creating_pr", message: "Saving the combined changes and creating one pull request." }
    : item);
  await db.from(batchJobsTable()).update({ progress: preparingProgress, updated_at: new Date().toISOString() })
    .eq("id", job.id).eq("github_id", job.github_id);
  const result = await publishPreparedCombinedBatch({
    fullName: job.repository, issueNumbers: job.issue_numbers, base: job.base_branch,
    baseSha: job.base_sha, baseTreeSha: job.base_tree_sha, jobId: job.id,
    issueResults: job.issue_results, changes: job.changes,
  });
  const includedIssues: number[] = Array.isArray(result.includedIssues)
    ? result.includedIssues.filter((issue: unknown): issue is number => typeof issue === "number")
    : [];
  const progress = preparingProgress.map((item: any) => ({
    ...item,
    stage: item.stage === "creating_pr" && result.status === "created" && includedIssues.includes(item.issue) ? "completed" : item.stage,
    message: item.stage === "creating_pr" ? (result.status === "created" ? "Included in the combined pull request." : "No combined pull request was created.") : item.message,
  }));
  const { error } = await db.from(batchJobsTable()).update({
    status: "completed", result, progress, updated_at: new Date().toISOString(),
  }).eq("id", job.id).eq("github_id", job.github_id);
  if (error) throw new Error("Pull request was prepared, but job completion could not be saved: " + error.message);
  return result;
}
