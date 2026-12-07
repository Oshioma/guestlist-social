// POST /api/magic/webhooks/github: events from Magic Setup's GitHub App.
//
//   * Signature (X-Hub-Signature-256, HMAC-SHA256 of the raw body) is checked
//     first with a constant-time compare; anything unsigned is rejected.
//   * Each delivery (X-GitHub-Delivery) is recorded once in
//     magic_webhook_events with a SHA-256 of the body; redeliveries are no-ops.
//   * Handlers only ever *downgrade* state (uninstalled, suspended, repo
//     deleted, authorisation revoked) or refresh names. Nothing in a webhook
//     can create a connection or point Magic at a new repository.

import { NextResponse } from "next/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { githubConfig } from "@/lib/magic/providers/github/config";
import { verifyGithubSignature } from "@/lib/magic/providers/github/webhook";
import { sha256Hex } from "@/lib/magic/crypto";
import { safeErrorMessage } from "@/lib/magic/redact";

export const dynamic = "force-dynamic";

const MAX_BODY = 5 * 1024 * 1024;

type Payload = {
  action?: string;
  installation?: { id: number; account?: { login: string } | null };
  repository?: { id: number; full_name: string; html_url: string; default_branch?: string };
  sender?: { id: number; login: string };
  after?: string;
  ref?: string;
};

export async function POST(req: Request) {
  const cfg = githubConfig();
  if (!cfg?.webhookSecret) return NextResponse.json({ error: "not_configured" }, { status: 503 });

  const len = Number(req.headers.get("content-length") ?? "0");
  if (len > MAX_BODY) return NextResponse.json({ error: "too_large" }, { status: 413 });
  const raw = await req.text();
  if (raw.length > MAX_BODY) return NextResponse.json({ error: "too_large" }, { status: 413 });
  if (!verifyGithubSignature(raw, req.headers.get("x-hub-signature-256"), cfg.webhookSecret)) {
    return NextResponse.json({ error: "bad_signature" }, { status: 401 });
  }

  const deliveryId = req.headers.get("x-github-delivery") ?? "";
  const event = req.headers.get("x-github-event") ?? "";
  if (!/^[A-Za-z0-9-]{1,100}$/.test(deliveryId) || !/^[a-z_]{1,60}$/.test(event)) {
    return NextResponse.json({ error: "bad_request" }, { status: 400 });
  }
  let payload: Payload;
  try {
    payload = JSON.parse(raw) as Payload;
  } catch {
    return NextResponse.json({ error: "bad_json" }, { status: 400 });
  }

  const admin = createAdminClient();
  const { error: dupErr } = await admin.from("magic_webhook_events").insert({
    provider: "github",
    event_id: deliveryId,
    event_type: payload.action ? `${event}.${payload.action}` : event,
    payload_digest: sha256Hex(raw),
  });
  if (dupErr) {
    // 23505 = already received this delivery.
    if (dupErr.code === "23505") return NextResponse.json({ ok: true, duplicate: true });
    return NextResponse.json({ error: "store_failed" }, { status: 500 });
  }

  let status: "processed" | "ignored" | "failed" = "processed";
  try {
    status = await handle(event, payload);
  } catch (e) {
    console.error("magic github webhook failed:", safeErrorMessage(e));
    status = "failed";
  }
  await admin
    .from("magic_webhook_events")
    .update({ status, processed_at: new Date().toISOString() })
    .eq("provider", "github")
    .eq("event_id", deliveryId);
  // Failures are recorded for operators; returning 200 avoids GitHub retry storms.
  return NextResponse.json({ ok: true, status });
}

async function handle(event: string, p: Payload): Promise<"processed" | "ignored"> {
  const admin = createAdminClient();
  const now = new Date().toISOString();

  if (event === "installation" && p.installation) {
    const next = p.action === "deleted" ? "deleted" : p.action === "suspend" ? "suspended" : p.action === "unsuspend" ? "active" : null;
    if (!next) return "ignored"; // "created" etc. are picked up when the user returns to Magic.
    await admin.from("magic_provider_installations").update({ status: next }).eq("provider", "github").eq("external_id", String(p.installation.id));
    return "processed";
  }

  if (event === "github_app_authorization" && p.action === "revoked" && p.sender) {
    const { data: conns } = await admin
      .from("magic_provider_connections")
      .select("id")
      .eq("provider", "github")
      .eq("external_account_id", String(p.sender.id));
    for (const c of conns ?? []) {
      await admin.from("magic_credentials").delete().eq("connection_id", c.id);
      await admin
        .from("magic_provider_connections")
        .update({ status: "revoked", revoked_at: now, last_error: "Magic Setup's access was removed on GitHub. Reconnect to continue." })
        .eq("id", c.id);
    }
    return "processed";
  }

  if (event === "repository" && p.repository) {
    const id = String(p.repository.id);
    const { data: rows } = await admin
      .from("magic_provider_resources")
      .select("id, metadata")
      .eq("provider", "github")
      .eq("resource_type", "repository")
      .eq("external_id", id)
      .neq("status", "detached");
    if (!rows?.length) return "ignored";
    for (const r of rows) {
      const metadata = r.metadata as Record<string, unknown>;
      if (p.action === "deleted") {
        await admin
          .from("magic_provider_resources")
          .update({ status: "error", metadata: { ...metadata, problem: "This repository was deleted on GitHub." } })
          .eq("id", r.id);
      } else if (p.action === "renamed" || p.action === "transferred") {
        const [owner, name] = p.repository.full_name.split("/");
        await admin
          .from("magic_provider_resources")
          .update({ external_name: p.repository.full_name, external_url: p.repository.html_url, metadata: { ...metadata, owner, name } })
          .eq("id", r.id);
      } else if (p.action === "archived") {
        await admin.from("magic_provider_resources").update({ metadata: { ...metadata, archived: true } }).eq("id", r.id);
      } else if (p.action === "unarchived") {
        await admin.from("magic_provider_resources").update({ metadata: { ...metadata, archived: false } }).eq("id", r.id);
      }
    }
    return "processed";
  }

  if (event === "push" && p.repository && p.after && p.ref) {
    const branch = p.ref.replace(/^refs\/heads\//, "");
    if (p.repository.default_branch && branch !== p.repository.default_branch) return "ignored";
    const { data: rows } = await admin
      .from("magic_provider_resources")
      .select("id, metadata")
      .eq("provider", "github")
      .eq("resource_type", "repository")
      .eq("external_id", String(p.repository.id))
      .eq("status", "active");
    for (const r of rows ?? []) {
      await admin
        .from("magic_provider_resources")
        .update({ metadata: { ...(r.metadata as Record<string, unknown>), last_push: { sha: /^[0-9a-f]{40}$/.test(p.after) ? p.after : null, at: now } } })
        .eq("id", r.id);
    }
    return rows?.length ? "processed" : "ignored";
  }

  return "ignored";
}
