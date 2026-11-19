import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { db } from "@/lib/db";
import { finalizeCombinedJob, type BatchJob } from "@/lib/combined-batch-jobs";

export const runtime = "nodejs";
export const maxDuration = 60;

export async function POST(request: NextRequest) {
  const session = await getSession();
  if (!session) return NextResponse.json({ error: "Connect GitHub first." }, { status: 401 });
  try {
    const { jobId } = await request.json();
    if (typeof jobId !== "string" || !/^[0-9a-f-]{36}$/i.test(jobId)) return NextResponse.json({ error: "A valid batch job ID is required." }, { status: 400 });
    const { data, error } = await db.from("autoissue_batch_jobs").select("*").eq("id", jobId).eq("github_id", session.githubId).single();
    if (error || !data) return NextResponse.json({ error: "Batch job not found." }, { status: 404 });
    const result = await finalizeCombinedJob(data as BatchJob);
    return NextResponse.json({ result });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Could not publish the combined pull request." }, { status: 500 });
  }
}
