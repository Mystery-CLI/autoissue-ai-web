import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { db } from "@/lib/db";
import { encryptToken } from "@/lib/crypto";
import { createSessionToken } from "@/lib/session";
import { usersTable } from "@/lib/tables";

export const STATE_COOKIE = "autoissue_oauth_state";

export function startGitHubOAuth() {
  const state = randomBytes(24).toString("hex");
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", env("GITHUB_CLIENT_ID"));
  url.searchParams.set("redirect_uri", env("GITHUB_CALLBACK_URL"));
  url.searchParams.set("scope", "read:user repo");
  url.searchParams.set("state", state);
  return { url: url.toString(), state };
}

export async function finishGitHubOAuth(code: string, state: string, expectedState: string) {
  const a = Buffer.from(createHash("sha256").update(expectedState).digest());
  const b = Buffer.from(createHash("sha256").update(state).digest());
  if (!expectedState || !state || !timingSafeEqual(a, b)) {
    throw new Error("GitHub sign-in state check failed. Please try again.");
  }

  const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: env("GITHUB_CLIENT_ID"),
      client_secret: env("GITHUB_CLIENT_SECRET"),
      code,
      redirect_uri: env("GITHUB_CALLBACK_URL"),
    }),
    cache: "no-store",
  });
  const tokenData = await tokenResponse.json();
  if (!tokenResponse.ok || !tokenData.access_token) {
    throw new Error(tokenData.error_description || tokenData.error || "GitHub authorization failed.");
  }

  const userResponse = await fetch("https://api.github.com/user", {
    headers: {
      Authorization: `Bearer ${tokenData.access_token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    },
    cache: "no-store",
  });
  const user = await userResponse.json();
  if (!userResponse.ok) throw new Error(user.message || "Could not read the GitHub account.");

  const encrypted = encryptToken(tokenData.access_token);
  const { error } = await db.from(usersTable()).upsert({
    github_id: user.id,
    github_login: user.login,
    avatar_url: user.avatar_url,
    encrypted_access_token: encrypted.encrypted,
    token_iv: encrypted.iv,
    token_auth_tag: encrypted.tag,
    token_updated_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  if (error) {
    console.error("Supabase GitHub-token save failed:", { code: error.code, message: error.message, details: error.details, hint: error.hint });
    throw new Error(`Supabase save failed (${error.code || "unknown"}): ${error.message}`);
  }

  const sessionToken = await createSessionToken(user.id, user.login);
  return { user, sessionToken };
}
