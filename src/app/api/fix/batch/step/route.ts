import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { db } from "@/lib/db";
import { batchJobsTable } from "@/lib/tables";
import { withGitHubUser } from "@/lib/github";
import { finalizeCombinedJob, processNextCombinedIssue, type BatchJob } from "@/lib/combined-batch-jobs";

export const runtime = "nodejs";
export const maxDuration = 180;

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: "Connect GitHub first." }, { status: 401 });
    const body = await request.json();
    const jobId = String(body.jobId || "");
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) {
      return NextResponse.json({ error: "A valid batch job ID is required." }, { status: 400 });
    }

    const { data, error } = await db.from(batchJobsTable()).select("*")
      .eq("id", jobId).eq("github_id", session.githubId).single();
    if (error || !data) return NextResponse.json({ error: "Batch job not found." }, { status: 404 });

    let job = data as BatchJob;
    if (job.status === "completed") {
      return NextResponse.json({ job });
    }

    // A serverless invocation can be interrupted after saving the last
    // completed issue but before the next step is requested. Failed jobs with
    // remaining issues are therefore resumable: retain all saved results,
    // changes, and progress, then continue at current_index.
    if (job.status === "failed" && job.current_index < job.issue_numbers.length) {
      const resumed = await db.from(batchJobsTable()).update({
        status: "running",
        error: null,
        updated_at: new Date().toISOString(),
      }).eq("id", job.id).eq("github_id", session.githubId)
        .eq("status", "failed").eq("current_index", job.current_index)
        .select("*").maybeSingle();
      if (resumed.error) throw new Error("Could not resume the interrupted batch: " + resumed.error.message);
      if (!resumed.data) {
        const latest = await db.from(batchJobsTable()).select("*")
          .eq("id", job.id).eq("github_id", session.githubId).single();
        if (latest.error || !latest.data) throw new Error("Could not reload the batch job.");
        job = latest.data as BatchJob;
      } else {
        job = resumed.data as BatchJob;
      }
    }
    if (job.status === "failed") return NextResponse.json({ job });

    try {
      job = await withGitHubUser(job.github_id, async () => {
        if (job.status === "running") {
          return await processNextCombinedIssue(job);
        }
        if (job.status === "finalizing") {
          await finalizeCombinedJob(job);
          const refreshed = await db.from(batchJobsTable()).select("*")
            .eq("id", job.id).eq("github_id", session.githubId).single();
          if (refreshed.error || !refreshed.data) throw new Error("Could not reload the completed batch job.");
          return refreshed.data as BatchJob;
        }
        return job;
      });
      if (job.status === "finalizing") {
        await withGitHubUser(job.github_id, () => finalizeCombinedJob(job));
        const refreshed = await db.from(batchJobsTable()).select("*")
          .eq("id", job.id).eq("github_id", session.githubId).single();
        if (refreshed.error || !refreshed.data) throw new Error("Could not reload the completed batch job.");
        job = refreshed.data as BatchJob;
      }
      return NextResponse.json({ job });
    } catch (error) {
      const message = error instanceof Error ? error.message : "The combined batch step failed.";
      await db.from(batchJobsTable()).update({
        status: "failed", error: message.slice(0, 2000), updated_at: new Date().toISOString(),
      }).eq("id", job.id).eq("github_id", session.githubId).neq("status", "completed");
      return NextResponse.json({ error: message }, { status: 500 });
    }
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not advance the combined batch." }, { status: 400 });
  }
}
