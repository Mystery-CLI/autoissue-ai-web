import { NextResponse } from "next/server";
import { startGitHubOAuth, STATE_COOKIE } from "@/lib/auth";

export const runtime = "nodejs";

export async function GET() {
  try {
    const { url, state } = startGitHubOAuth();
    const response = NextResponse.redirect(url);
    response.cookies.set(STATE_COOKIE, state, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      path: "/",
      maxAge: 600,
    });
    return response;
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "OAuth setup failed" },
      { status: 500 }
    );
  }
}
