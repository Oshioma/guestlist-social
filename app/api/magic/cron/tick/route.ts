// POST/GET /api/magic/cron/tick: run due Magic workflow jobs.
//
// Called every minute by Supabase pg_cron (job "magic-workflow-tick", via
// public.call_app_cron; see supabase/migrations/20261211_magic_workflow.sql).
// Requires `Authorization: Bearer <CRON_SECRET>` and fails closed when
// CRON_SECRET isn't set. Unlike older cron routes it does NOT accept the
// spoofable x-vercel-cron header.

import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { runDueJobs } from "@/lib/magic/workflow/engine";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

function authorised(req: Request): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const auth = req.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return false;
  const a = Buffer.from(auth.slice(7));
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

async function handle(req: Request) {
  if (!authorised(req)) return NextResponse.json({ error: "unauthorised" }, { status: 401 });
  const { ran } = await runDueJobs({ budgetMs: 50_000, worker: "cron" });
  return NextResponse.json({ ok: true, ran });
}

export const POST = handle;
export const GET = handle;
