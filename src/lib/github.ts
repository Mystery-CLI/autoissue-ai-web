import { db } from "@/lib/db";
import { decryptToken } from "@/lib/crypto";
import { getSession } from "@/lib/session";

export async function githubFetch<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const session = await getSession();
  if (!session) throw new Error("Please connect your GitHub account first.");
  const { data, error } = await db.from("autoissue_users").select("encrypted_access_token,token_iv,token_auth_tag").eq("github_id", session.githubId).single();
  if (error || !data) throw new Error("Your GitHub connection could not be loaded. Please reconnect.");
  const token = decryptToken(data.encrypted_access_token, data.token_iv, data.token_auth_tag);
  const response = await fetch(`https://api.github.com${path}`, {
    ...init,
    headers: { Accept: "application/vnd.github+json", Authorization: `Bearer ${token}`, "X-GitHub-Api-Version": "2022-11-28", "Content-Type": "application/json", ...(init.headers || {}) },
    cache: "no-store",
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.message || `GitHub API returned ${response.status}`);
  return body as T;
}
export async function githubTokenForCurrentUser(): Promise<string> {
  const session = await getSession();
  if (!session) throw new Error("Please connect your GitHub account first.");
  const { data, error } = await db.from("autoissue_users").select("encrypted_access_token,token_iv,token_auth_tag").eq("github_id", session.githubId).single();
  if (error || !data) throw new Error("GitHub connection missing. Please reconnect.");
  return decryptToken(data.encrypted_access_token, data.token_iv, data.token_auth_tag);
}
