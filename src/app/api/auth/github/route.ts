import { NextResponse } from "next/server";
import { startGitHubOAuth } from "@/lib/auth";
export async function GET() { try { return NextResponse.redirect(await startGitHubOAuth()); } catch (e) { return NextResponse.json({ error: e instanceof Error ? e.message : "OAuth setup failed" }, { status: 500 }); } }
