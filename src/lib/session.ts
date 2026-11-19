import { SignJWT, jwtVerify } from "jose";
import { cookies } from "next/headers";
import { env } from "@/lib/env";
const COOKIE = "autoissue_session";
const key = () => new TextEncoder().encode(env("SESSION_SECRET"));
export async function setSession(githubId: number, login: string) {
  const token = await new SignJWT({ githubId, login }).setProtectedHeader({ alg: "HS256" }).setIssuedAt().setExpirationTime("7d").sign(key());
  (await cookies()).set(COOKIE, token, { httpOnly: true, secure: process.env.NODE_ENV === "production", sameSite: "lax", path: "/", maxAge: 60 * 60 * 24 * 7 });
}
export async function getSession(): Promise<{ githubId: number; login: string } | null> {
  const token = (await cookies()).get(COOKIE)?.value;
  if (!token) return null;
  try {
    const { payload } = await jwtVerify(token, key());
    if (typeof payload.githubId !== "number" || typeof payload.login !== "string") return null;
    return { githubId: payload.githubId, login: payload.login };
  } catch { return null; }
}
export async function clearSession() { (await cookies()).delete(COOKIE); }
