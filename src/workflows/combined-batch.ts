import { db } from "@/lib/db";
import { withGitHubUser } from "@/lib/github";
import { finalizeCombinedJob, processNextCombinedIssue, type BatchJob } from "@/lib/combined-batch-jobs";
import { batchJobsTable } from "@/lib/tables";

async function getBatchJob(jobId: string): Promise<BatchJob> {
  const { data, error } = await db.from(batchJobsTable()).select("*").eq("id", jobId).single();
  if (error || !data) throw new Error("Combined batch job was not found.");
  return data as BatchJob;
}

async function loadBatchJobStep(jobId: string): Promise<BatchJob> {
  "use step";
  return getBatchJob(jobId);
}

async function processBatchIssueStep(jobId: string): Promise<void> {
  "use step";
  const job = await getBatchJob(jobId);
  await withGitHubUser(job.github_id, () => processNextCombinedIssue(job));
}

async function publishCombinedBatchStep(jobId: string) {
  "use step";
  const job = await getBatchJob(jobId);
  return withGitHubUser(job.github_id, () => finalizeCombinedJob(job));
}

async function markBatchFailedStep(jobId: string, message: string) {
  "use step";
  await db.from(batchJobsTable()).update({
    status: "failed",
    error: message.slice(0, 2000),
    updated_at: new Date().toISOString(),
  }).eq("id", jobId);
}

export async function combinedBatchWorkflow(jobId: string) {
  "use workflow";
  try {
    const job = await loadBatchJobStep(jobId);
    for (let index = job.current_index; index < job.issue_numbers.length; index++) {
      await processBatchIssueStep(jobId);
    }
    return await publishCombinedBatchStep(jobId);
  } catch (error) {
    const message = error instanceof Error ? error.message : "The combined batch workflow failed.";
    await markBatchFailedStep(jobId, message);
    throw error;
  }
}
