import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { env } from "@/lib/env";

export const SESSION_COOKIE = "autoissue_session";
const key = () => new TextEncoder().encode(env("SESSION_SECRET"));

export async function createSessionToken(githubId: number, login: string): Promise<string> {
  return new SignJWT({ githubId, login })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt()
    .setExpirationTime("7d")
    .sign(key());
}

export async function getSession(): Promise<{ githubId: number; login: string } | null> {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, key());
    if (typeof payload.githubId !== "number" || typeof payload.login !== "string") return null;
    return { githubId: payload.githubId, login: payload.login };
  } catch {
    return null;
  }
}

export async function clearSession() {
  (await cookies()).delete(SESSION_COOKIE);
}
