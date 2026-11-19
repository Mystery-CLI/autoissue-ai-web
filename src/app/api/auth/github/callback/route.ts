import { NextRequest, NextResponse } from "next/server";
import { finishGitHubOAuth } from "@/lib/auth";
export async function GET(request: NextRequest) {
 const url = new URL(request.url); const code = url.searchParams.get("code"); const state = url.searchParams.get("state"); const error = url.searchParams.get("error");
 if (error || !code || !state) return NextResponse.redirect(new URL(`/?authError=${encodeURIComponent(error || "missing_code_or_state")}`, request.url));
 try { await finishGitHubOAuth(code, state); return NextResponse.redirect(new URL("/", request.url)); }
 catch (e) { return NextResponse.redirect(new URL(`/?authError=${encodeURIComponent(e instanceof Error ? e.message : "GitHub sign-in failed")}`, request.url)); }
}
