// POST/GET /api/magic/cron/health: scheduled, read-only website health checks.
//
// Called hourly by Supabase pg_cron (job "magic-health-hourly", via
// public.call_app_cron; see supabase/migrations/20261214_magic_maintenance.sql).
// Each call checks up to ten live websites not checked in the last 24 hours.
// Requires `Authorization: Bearer <CRON_SECRET>` and fails closed when
// CRON_SECRET isn't set.

import { NextResponse } from "next/server";
import { timingSafeEqual } from "node:crypto";
import { runScheduledHealthChecks } from "@/lib/magic/server/health";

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
  const result = await runScheduledHealthChecks({ budgetMs: 60_000, limit: 10 });
  return NextResponse.json({ ok: true, ...result });
}

export const POST = handle;
export const GET = handle;
