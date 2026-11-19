import { randomBytes, createHash, timingSafeEqual } from "node:crypto";
import { cookies } from "next/headers";
import { env } from "@/lib/env";
import { db } from "@/lib/db";
import { encryptToken } from "@/lib/crypto";
import { setSession } from "@/lib/session";

const STATE_COOKIE = "autoissue_oauth_state";
export async function startGitHubOAuth() {
  const state = randomBytes(24).toString("hex");
  (await cookies()).set(STATE_COOKIE, state, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: 600 });
  const url = new URL("https://github.com/login/oauth/authorize");
  url.searchParams.set("client_id", env("GITHUB_CLIENT_ID"));
  url.searchParams.set("redirect_uri", env("GITHUB_CALLBACK_URL"));
  url.searchParams.set("scope", "read:user repo");
  url.searchParams.set("state", state);
  return url.toString();
}
export async function finishGitHubOAuth(code: string, state: string) {
  const jar = await cookies();
  const expected = jar.get(STATE_COOKIE)?.value || "";
  jar.delete(STATE_COOKIE);
  const a = Buffer.from(createHash("sha256").update(expected).digest());
  const b = Buffer.from(createHash("sha256").update(state).digest());
  if (!expected || !state || !timingSafeEqual(a, b)) throw new Error("GitHub sign-in state check failed. Please try again.");
  const tokenResponse = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST", headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({ client_id: env("GITHUB_CLIENT_ID"), client_secret: env("GITHUB_CLIENT_SECRET"), code, redirect_uri: env("GITHUB_CALLBACK_URL") }),
  });
  const tokenData = await tokenResponse.json();
  if (!tokenResponse.ok || !tokenData.access_token) throw new Error(tokenData.error_description || tokenData.error || "GitHub authorization failed.");
  const userResponse = await fetch("https://api.github.com/user", { headers: { Authorization: `Bearer ${tokenData.access_token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" }, cache: "no-store" });
  const user = await userResponse.json();
  if (!userResponse.ok) throw new Error(user.message || "Could not read the GitHub account.");
  const encrypted = encryptToken(tokenData.access_token);
  const { error } = await db.from("autoissue_users").upsert({ github_id: user.id, github_login: user.login, avatar_url: user.avatar_url, encrypted_access_token: encrypted.encrypted, token_iv: encrypted.iv, token_auth_tag: encrypted.tag, token_updated_at: new Date().toISOString(), updated_at: new Date().toISOString() });
  if (error) throw new Error("Could not securely save your GitHub connection.");
  await setSession(user.id, user.login);
  return user;
}
