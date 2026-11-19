import { NextRequest, NextResponse } from "next/server";
import { finishGitHubOAuth, STATE_COOKIE } from "@/lib/auth";
import { SESSION_COOKIE } from "@/lib/session";

export const runtime = "nodejs";

function failedRedirect(request: NextRequest, message: string) {
  const response = NextResponse.redirect(
    new URL(`/?authError=${encodeURIComponent(message)}`, request.url)
  );
  response.cookies.set(STATE_COOKIE, "", { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: 0 });
  return response;
}

export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  const oauthError = url.searchParams.get("error");
  const expectedState = request.cookies.get(STATE_COOKIE)?.value || "";

  if (oauthError || !code || !state) {
    return failedRedirect(request, oauthError || "GitHub did not return an authorization code.");
  }

  try {
    const { sessionToken } = await finishGitHubOAuth(code, state, expectedState);
    const response = NextResponse.redirect(new URL("/", request.url));
    const production = process.env.NODE_ENV === "production";
    response.cookies.set(SESSION_COOKIE, sessionToken, {
      httpOnly: true,
      secure: production,
      sameSite: "lax",
      path: "/",
      maxAge: 60 * 60 * 24 * 7,
    });
    response.cookies.set(STATE_COOKIE, "", {
      httpOnly: true,
      secure: production,
      sameSite: "lax",
      path: "/",
      maxAge: 0,
    });
    return response;
  } catch (error) {
    return failedRedirect(
      request,
      error instanceof Error ? error.message : "GitHub sign-in failed."
    );
  }
}
