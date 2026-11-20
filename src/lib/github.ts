import { AsyncLocalStorage } from "node:async_hooks";
import { db } from "@/lib/db";
import { decryptToken } from "@/lib/crypto";
import { getSession } from "@/lib/session";
import { usersTable } from "@/lib/tables";

const workflowGithubUser = new AsyncLocalStorage<number>();

export function withGitHubUser<T>(githubId: number, callback: () => Promise<T>): Promise<T> {
  return workflowGithubUser.run(githubId, callback);
}

export async function githubFetch<T = any>(path: string, init: RequestInit = {}): Promise<T> {
  const workflowGithubId = workflowGithubUser.getStore();
  const session = workflowGithubId ? { githubId: workflowGithubId } : await getSession();
  if (!session) throw new Error("Please connect your GitHub account first.");
  const { data, error } = await db.from(usersTable()).select("encrypted_access_token,token_iv,token_auth_tag").eq("github_id", session.githubId).single();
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
export async function githubFetchAll<T = any>(path: string, maxPages = 100): Promise<T[]> {
  const all: T[] = [];
  for (let page = 1; page <= maxPages; page++) {
    const separator = path.includes("?") ? "&" : "?";
    const batch = await githubFetch<T[]>(`${path}${separator}per_page=100&page=${page}`);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
  throw new Error(`GitHub returned the maximum of ${maxPages * 100} records. Narrow the request and try again.`);
}

export async function githubTokenForCurrentUser(): Promise<string> {
  const workflowGithubId = workflowGithubUser.getStore();
  const session = workflowGithubId ? { githubId: workflowGithubId } : await getSession();
  if (!session) throw new Error("Please connect your GitHub account first.");
  const { data, error } = await db.from(usersTable()).select("encrypted_access_token,token_iv,token_auth_tag").eq("github_id", session.githubId).single();
  if (error || !data) throw new Error("GitHub connection missing. Please reconnect.");
  return decryptToken(data.encrypted_access_token, data.token_iv, data.token_auth_tag);
}
