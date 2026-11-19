import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/session";
import { scanRepository } from "@/lib/scan";
export const runtime = "nodejs";
export async function POST(request: NextRequest) {
 try { if (!(await getSession())) return NextResponse.json({ error: "Connect GitHub first." }, { status: 401 }); const body = await request.json(); const repository = String(body.repository || "").trim(); if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) return NextResponse.json({ error: "Repository must be owner/name." }, { status: 400 }); return NextResponse.json(await scanRepository(repository)); }
 catch (e) { return NextResponse.json({ error: e instanceof Error ? e.message : "Repository scan failed." }, { status: 400 }); }
}
