import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { createIssuePullRequest } from "@/lib/fix";
export const runtime = "nodejs";
export const maxDuration = 60;
export async function POST(request: NextRequest) {
 try { if (!(await getSession())) return NextResponse.json({ error: "Connect GitHub first." }, { status: 401 }); const body = await request.json(); const repository = String(body.repository || "").trim(); const issueNumber = Number(body.issueNumber); if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || !Number.isInteger(issueNumber) || issueNumber < 1) return NextResponse.json({ error: "Invalid repository or issue number." }, { status: 400 }); return NextResponse.json(await createIssuePullRequest(repository, issueNumber)); }
 catch (e) { return NextResponse.json({ error: e instanceof Error ? e.message : "Issue fix failed." }, { status: 400 }); }
}
