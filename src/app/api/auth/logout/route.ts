import { NextResponse } from "next/server";
import { clearSession, getSession } from "@/lib/session";
import { db } from "@/lib/db";
export async function POST() {
  const session = await getSession();
  if (session) await db.from("autoissue_users").delete().eq("github_id", session.githubId);
  await clearSession();
  return NextResponse.json({ ok: true });
}
