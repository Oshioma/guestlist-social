// POST /api/magic/webhooks/vercel: events from Magic Setup's Vercel Integration.
//
//   * Signature (x-vercel-signature, HMAC-SHA1 of the raw body keyed with the
//     integration client secret) is checked first, constant-time.
//   * Each event id is recorded once in magic_webhook_events with a SHA-256 of
//     the body; redeliveries are no-ops.
//   * Only projects and installations Magic already tracks are touched, and
//     only to update deployment status or downgrade state (installation
//     removed, project deleted). A webhook can't attach anything new.

import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { vercelConfig } from "@/lib/magic/providers/vercel/config";
import { verifyVercelSignature } from "@/lib/magic/providers/vercel/webhook";
import { mapDeploymentState } from "@/lib/magic/server/vercel";
import { sha256Hex } from "@/lib/magic/crypto";
import { redactString, safeErrorMessage } from "@/lib/magic/redact";

export const dynamic = "force-dynamic";

const MAX_BODY = 2 * 1024 * 1024;

type Event = {
  id?: string;
  type?: string;
  createdAt?: number;
  payload?: {
    team?: { id?: string | null } | null;
    configuration?: { id?: string } | null;
    installationId?: string;
    project?: { id?: string } | null;
    target?: string | null;
    deployment?: { id?: string; url?: string; name?: string; meta?: Record<string, string | undefined>; inspectorUrl?: string } | null;
    links?: { deployment?: string } | null;
  };
};

const DEPLOYMENT_STATE: Record<string, string> = {
  "deployment.created": "BUILDING",
  "deployment.succeeded": "READY",
  "deployment.ready": "READY",
  "deployment.error": "ERROR",
  "deployment.canceled": "CANCELED",
};

export async function POST(req: Request) {
  const cfg = vercelConfig();
  if (!cfg) return NextResponse.json({ error: "not_configured" }, { status: 503 });
  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BODY) return NextResponse.json({ error: "too_large" }, { status: 413 });
  const raw = await req.text();
  if (raw.length > MAX_BODY) return NextResponse.json({ error: "too_large" }, { status: 413 });
  if (!verifyVercelSignature(raw, req.headers.get("x-vercel-signature"), cfg.clientSecret)) {
    return NextResponse.json({ error: "bad_signature" }, { status: 401 });
  }
  let ev: Event;
  try {
    ev = JSON.parse(raw) as Event;
  } catch {
    return NextResponse.json({ error: "bad_json" }, { status: 400 });
  }
  const id = typeof ev.id === "string" ? ev.id : "";
  const type = typeof ev.type === "string" ? ev.type : "";
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(id) || !/^[a-z0-9.-]{1,80}$/.test(type)) return NextResponse.json({ error: "bad_request" }, { status: 400 });

  const admin = createAdminClient();
  const { error: dupErr } = await admin.from("magic_webhook_events").insert({ provider: "vercel", event_id: id, event_type: type, payload_digest: sha256Hex(raw) });
  if (dupErr) {
    if (dupErr.code === "23505") return NextResponse.json({ ok: true, duplicate: true });
    return NextResponse.json({ error: "store_failed" }, { status: 500 });
  }

  let status: "processed" | "ignored" | "failed" = "processed";
  try {
    status = await handle(type, ev);
  } catch (e) {
    console.error("magic vercel webhook failed:", safeErrorMessage(e));
    status = "failed";
  }
  await admin.from("magic_webhook_events").update({ status, processed_at: new Date().toISOString() }).eq("provider", "vercel").eq("event_id", id);
  return NextResponse.json({ ok: true, status });
}

async function handle(type: string, ev: Event): Promise<"processed" | "ignored"> {
  const admin = createAdminClient();
  const p = ev.payload ?? {};
  const configurationId = p.configuration?.id ?? p.installationId ?? null;

  if (type === "integration-configuration.removed" && configurationId) {
    const { data: conns } = await admin
      .from("magic_provider_connections")
      .select("id")
      .eq("provider", "vercel")
      .eq("external_account_id", configurationId)
      .in("status", ["connected", "expired", "error"]);
    for (const c of conns ?? []) {
      await admin.from("magic_credentials").delete().eq("connection_id", c.id);
      await admin
        .from("magic_provider_connections")
        .update({ status: "revoked", revoked_at: new Date().toISOString(), last_error: "Magic Setup was removed from this Vercel account. Your websites keep running; reconnect to manage them." })
        .eq("id", c.id);
    }
    return conns?.length ? "processed" : "ignored";
  }

  const projectId = p.project?.id;
  if (!projectId) return "ignored";
  // Only Vercel projects Magic tracks; with a configuration id, only through that installation.
  const { data: rows } = await admin
    .from("magic_provider_resources")
    .select("id, account_id, project_id, connection_id, metadata")
    .eq("provider", "vercel")
    .eq("resource_type", "project")
    .eq("external_id", projectId)
    .eq("status", "active");
  if (!rows?.length) return "ignored";

  if (type === "project.removed") {
    for (const r of rows) {
      await admin
        .from("magic_provider_resources")
        .update({ status: "error", metadata: { ...(r.metadata as Record<string, unknown>), problem: "This project was deleted on Vercel." } })
        .eq("id", r.id);
    }
    return "processed";
  }

  const raw = DEPLOYMENT_STATE[type];
  const d = p.deployment;
  if (!raw || !d?.id || !/^dpl_[A-Za-z0-9]+$/.test(d.id)) return "ignored";
  // Deliveries can arrive out of order: never move a finished deployment back to "building".
  const { data: prior } = await admin.from("magic_deployments").select("state").eq("provider", "vercel").eq("provider_deployment_id", d.id).maybeSingle();
  if (prior && ["ready", "error", "canceled"].includes(String(prior.state)) && raw === "BUILDING") return "ignored";
  for (const r of rows) {
    await admin.from("magic_deployments").upsert(
      {
        account_id: r.account_id,
        project_id: r.project_id,
        provider: "vercel",
        provider_deployment_id: d.id,
        url: d.url && /^[a-z0-9.-]+$/i.test(d.url) ? `https://${d.url}` : null,
        state: mapDeploymentState(raw),
        target: p.target === "production" ? "production" : "preview",
        git_ref: d.meta?.githubCommitRef ?? null,
        git_sha: d.meta?.githubCommitSha && /^[0-9a-f]{40}$/.test(d.meta.githubCommitSha) ? d.meta.githubCommitSha : null,
        commit_message: d.meta?.githubCommitMessage ? redactString(d.meta.githubCommitMessage.split("\n")[0]).slice(0, 200) : null,
        created_at_provider: ev.createdAt ? new Date(ev.createdAt).toISOString() : null,
        ready_at: raw === "READY" ? new Date().toISOString() : null,
        inspector_url: p.links?.deployment && /^https:\/\/vercel\.com\//.test(p.links.deployment) ? p.links.deployment : null,
        connection_id: r.connection_id,
      },
      { onConflict: "provider,provider_deployment_id" }
    );
  }
  return "processed";
}
