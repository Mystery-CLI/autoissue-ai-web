import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { githubFetch } from "@/lib/github";
import { createIssueApproval } from "@/lib/approval";

export const runtime = "nodejs";

export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return NextResponse.json({ error: "Connect GitHub first." }, { status: 401 });

    const body = await request.json();
    const repository = String(body.repository || "").trim();
    const issueNumbers: unknown = body.issueNumbers;
    const parts = repository.split("/");
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository) || parts.some((part) => part === "." || part === "..")) {
      return NextResponse.json({ error: "Repository must be a valid owner/name." }, { status: 400 });
    }
    if (!Array.isArray(issueNumbers) || issueNumbers.length < 1 || issueNumbers.length > 1000
      || issueNumbers.some((n) => !Number.isSafeInteger(n) || n < 1)
      || new Set(issueNumbers).size !== issueNumbers.length) {
      return NextResponse.json({ error: "Provide a unique list of valid issue numbers (maximum 1,000)." }, { status: 400 });
    }

    // This also verifies that the connected GitHub account can access the selected repository.
    await githubFetch(`/repos/${repository}`);
    const approvals = await Promise.all(issueNumbers.map((number: number) =>
      createIssueApproval(session.githubId, repository, number)
    ));
    return NextResponse.json({ approvals });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not approve this batch.";
    const status = message.includes("connect your GitHub") ? 401 : 400;
    return NextResponse.json({ error: message }, { status });
  }
}
