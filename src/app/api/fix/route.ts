import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { verifyIssueApproval } from "@/lib/approval";
import { createIssuePullRequest } from "@/lib/fix";
export const runtime = "nodejs";
export const maxDuration = 180;

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: "Connect GitHub first." }, { status: 401 });
    const body = await request.json();
    const repository = String(body.repository || "").trim();
    const issueNumber = Number(body.issueNumber);
    const approvalToken = String(body.approvalToken || "");
    const parts = repository.split("/");
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)
      || parts.some((part) => part === "." || part === "..")
      || !Number.isSafeInteger(issueNumber) || issueNumber < 1) {
      return NextResponse.json({ error: "Invalid repository or issue number." }, { status: 400 });
    }
    if (!approvalToken) return NextResponse.json({ error: "This issue has no batch approval. Approve the repository batch before requesting a fix." }, { status: 403 });
    const approved = await verifyIssueApproval(approvalToken, session.githubId, repository, issueNumber).catch(() => false);
    if (!approved) return NextResponse.json({ error: "The approval is invalid, expired, or belongs to another account or issue. Approve the batch again." }, { status: 403 });
    return NextResponse.json(await createIssuePullRequest(repository, issueNumber));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Issue fix failed." }, { status: 400 });
  }
}
