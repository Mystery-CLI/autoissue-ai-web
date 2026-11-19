import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { verifyIssueApproval } from "@/lib/approval";
import { createIssuePullRequest } from "@/lib/fix";
import { db } from "@/lib/db";
import { startCombinedJob } from "@/lib/combined-batch-jobs";
import { start } from "workflow/api";
import { combinedBatchWorkflow } from "@/workflows/combined-batch";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function GET(request: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Connect GitHub first." }, { status: 401 });
  const jobId = new URL(request.url).searchParams.get("jobId");
  if (!jobId || !/^[0-9a-f-]{36}$/i.test(jobId)) return NextResponse.json({ error: "A valid batch job ID is required." }, { status: 400 });
  const { data, error } = await db.from("autoissue_batch_jobs").select("*").eq("id", jobId).eq("github_id", session.githubId).single();
  if (error || !data) return NextResponse.json({ error: "Batch job not found." }, { status: 404 });
  return NextResponse.json({ job: data });
}

type ProgressEvent = { issue: number; stage: string; message: string };
const encoder = new TextEncoder();

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: "Connect GitHub first." }, { status: 401 });
    const body = await request.json();
    const repository = String(body.repository || "").trim();
    const mode = body.mode === "combined" ? "combined" : body.mode === "separate" ? "separate" : "";
    const approvals = body.approvals;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !mode) {
      return NextResponse.json({ error: "Choose a repository and a valid pull request option." }, { status: 400 });
    }
    if (!Array.isArray(approvals) || approvals.length < 1 || approvals.length > 50
      || approvals.some((item) => !Number.isSafeInteger(item?.issueNumber) || item.issueNumber < 1 || typeof item?.token !== "string")) {
      return NextResponse.json({ error: "Select between 1 and 50 approved issues at a time." }, { status: 400 });
    }
    const unique = new Set(approvals.map((item) => item.issueNumber));
    if (unique.size !== approvals.length) return NextResponse.json({ error: "Duplicate issue selected." }, { status: 400 });
    for (const item of approvals) {
      const valid = await verifyIssueApproval(item.token, session.githubId, repository, item.issueNumber).catch(() => false);
      if (!valid) return NextResponse.json({ error: `Approval for issue #${item.issueNumber} is invalid or expired. Please approve again.` }, { status: 403 });
    }

    if (mode === "combined") {
      const job = await startCombinedJob(session.githubId, repository, approvals.map((item: any) => item.issueNumber));
      try {
        const run = await start(combinedBatchWorkflow, [job.id]);
        const { error: saveError } = await db.from("autoissue_batch_jobs").update({ workflow_run_id: run.runId }).eq("id", job.id).eq("github_id", session.githubId);
        if (saveError) throw new Error("Workflow started but its run ID could not be saved: " + saveError.message);
        return NextResponse.json({ jobId: job.id, runId: run.runId, status: job.status, progress: job.progress });
      } catch (error) {
        await db.from("autoissue_batch_jobs").update({ status: "failed", error: error instanceof Error ? error.message : "Could not start the durable workflow." }).eq("id", job.id).eq("github_id", session.githubId);
        throw error;
      }
    }

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const terminal = new Set<number>();
        const emit = (event: { type: "progress"; progress: ProgressEvent } | { type: "result"; result: any } | { type: "error"; error: string } | { type: "done" }) => {
          controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
        };
        const onProgress = (progress: ProgressEvent) => {
          if (progress.stage === "completed" || progress.stage === "needs_attention") terminal.add(progress.issue);
          emit({ type: "progress", progress });
        };
        try {
          if (mode === "combined") {
            throw new Error("Combined jobs must be started through the durable job endpoint.");
          } else {
            const results = [];
            for (let start = 0; start < approvals.length; start += 3) {
              const group = approvals.slice(start, start + 3);
              const groupResults = await Promise.all(group.map(async (item: { issueNumber: number }) => {
                try {
                  const result = await createIssuePullRequest(repository, item.issueNumber, onProgress);
                  if (result.status === "skipped" && !terminal.has(item.issueNumber)) {
                    onProgress({ issue: item.issueNumber, stage: "needs_attention", message: result.reason || "This issue needs human attention." });
                  }
                  return { issue: item.issueNumber, ...result };
                } catch (error) {
                  const message = error instanceof Error ? error.message : "Fix failed.";
                  onProgress({ issue: item.issueNumber, stage: "needs_attention", message });
                  return { issue: item.issueNumber, status: "error", error: message };
                }
              }));
              results.push(...groupResults);
            }
            emit({ type: "result", result: { mode, results } });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : "Batch fix failed.";
          for (const item of approvals) {
            if (!terminal.has(item.issueNumber)) onProgress({ issue: item.issueNumber, stage: "needs_attention", message });
          }
          emit({ type: "error", error: message });
        } finally {
          emit({ type: "done" });
          controller.close();
        }
      },
    });
    return new NextResponse(stream, {
      headers: {
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "X-Accel-Buffering": "no",
      },
    });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Batch fix failed." }, { status: 400 });
  }
}
