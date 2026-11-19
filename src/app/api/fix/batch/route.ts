import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { verifyIssueApproval } from "@/lib/approval";
import { createCombinedIssuePullRequest, createIssuePullRequest } from "@/lib/fix";

export const runtime = "nodejs";
export const maxDuration = 300;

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
      const result = await createCombinedIssuePullRequest(repository, approvals.map((item) => item.issueNumber));
      return NextResponse.json({ mode, result });
    }

    const results = [];
    for (const item of approvals) {
      try {
        results.push({ issue: item.issueNumber, ...(await createIssuePullRequest(repository, item.issueNumber)) });
      } catch (error) {
        results.push({ issue: item.issueNumber, status: "error", error: error instanceof Error ? error.message : "Fix failed." });
      }
    }
    return NextResponse.json({ mode, results });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "Batch fix failed." }, { status: 400 });
  }
}
