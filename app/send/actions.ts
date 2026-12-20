"use server";

import { randomBytes, randomUUID } from "node:crypto";
import { headers } from "next/headers";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/admin";
import { captchaDisabled, verifyTurnstile } from "@/lib/auth/turnstile";
import { pokeVideoWorker } from "@/lib/video/worker";
import {
  ASPECTS,
  ORIGINALS_BUCKET,
  PUBLIC_MAX_BYTES,
  PUBLIC_MAX_FILES,
  VIDEO_EXTENSIONS,
  VIDEO_MIME_BY_EXT,
} from "@/lib/video/types";
import { findActiveLink } from "@/lib/video/uploadLinks";

// Upload links: no sign-in. The link token (and later the result token) is the
// only authority, so every call here looks it up first and only ever touches
// that link's client and that upload's project. The service role is used
// because there is no session; every query is scoped by the token's ids.

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

const MIN_FILL_MS = 1500;

const StartInput = z.object({
  token: z.string().min(20).max(64),
  name: z.string().trim().min(1, "Give the video a name").max(140),
  files: z
    .array(z.object({ name: z.string().trim().min(1).max(300), size: z.number().int().positive() }))
    .min(1, "Add your footage")
    .max(PUBLIC_MAX_FILES, `Send up to ${PUBLIC_MAX_FILES} files at a time`),
  captcha: z.string().max(4096).nullable(),
  company: z.string().max(200).default(""), // honeypot: people never fill this
  renderedAt: z.number().int().nonnegative(),
});

const ext = (name: string) => name.split(".").pop()?.toLowerCase() ?? "";

export async function startLinkUpload(
  input: z.input<typeof StartInput>
): Promise<Result<{ resultToken: string; uploads: { path: string; signature: string; mimeType: string }[] }>> {
  const parsed = StartInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the form" };
  const { token, name, files, captcha, company, renderedAt } = parsed.data;

  // Bots: honeypot filled or submitted implausibly fast → quiet, generic no.
  if (company.trim() || Date.now() - renderedAt < MIN_FILL_MS) {
    return { ok: false, error: "That didn't go through. Please try again." };
  }
  for (const f of files) {
    if (!(VIDEO_EXTENSIONS as readonly string[]).includes(ext(f.name))) {
      return { ok: false, error: `${f.name}: only MP4, MOV and WebM videos are supported` };
    }
  }
  if (files.reduce((s, f) => s + f.size, 0) > PUBLIC_MAX_BYTES) {
    return { ok: false, error: "That's more than 2 GB. Send fewer or shorter clips." };
  }

  const link = await findActiveLink(token);
  if (!link) return { ok: false, error: "This upload link isn't working any more. Ask for a new one." };

  const h = await headers();
  const ip = h.get("x-forwarded-for")?.split(",")[0]?.trim() || h.get("x-real-ip") || undefined;
  // The bot check runs once Turnstile keys are set up. Without them the link
  // itself (private, can be switched off), the honeypot, the size caps and
  // the daily limit still apply.
  try {
    if (process.env.TURNSTILE_SECRET_KEY && !captchaDisabled()) await verifyTurnstile(captcha, { remoteip: ip });
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "Please complete the check and try again." };
  }

  const admin = createAdminClient();
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { count } = await admin
    .from("video_projects")
    .select("id", { count: "exact", head: true })
    .eq("upload_link_id", link.id)
    .gte("created_at", since);
  if ((count ?? 0) >= link.daily_limit) {
    return { ok: false, error: "This link has had a lot of uploads today. Please try again tomorrow." };
  }

  const { data: settings } = await admin
    .from("video_client_settings")
    .select("default_aspect, default_duration_s")
    .eq("client_id", link.client_id)
    .maybeSingle();
  const aspect = (ASPECTS as readonly string[]).includes(String(settings?.default_aspect))
    ? (settings!.default_aspect as string)
    : "9:16";

  const projectId = randomUUID();
  const resultToken = randomBytes(24).toString("base64url");
  const planned = files.map((f) => ({
    path: `${link.client_id}/${projectId}/${randomUUID()}.${ext(f.name)}`,
    name: f.name,
    size: f.size,
  }));

  const { error } = await admin.from("video_projects").insert({
    id: projectId,
    client_id: link.client_id,
    name,
    kind: "single",
    brief: "One short social media video made from the best moments of this footage.",
    reel_count: 1,
    reel_duration_s: Number(settings?.default_duration_s) || 30,
    aspect_ratio: aspect,
    allow_reuse: false,
    approve_plan_first: true, // staff check the plan before anything is made
    upload_link_id: link.id,
    public_token: resultToken,
    public_uploads: planned,
  });
  if (error) return { ok: false, error: "Couldn't start the upload. Please try again." };

  const uploads: { path: string; signature: string; mimeType: string }[] = [];
  for (const p of planned) {
    const { data, error: signError } = await admin.storage.from(ORIGINALS_BUCKET).createSignedUploadUrl(p.path);
    if (signError || !data) return { ok: false, error: "Couldn't start the upload. Please try again." };
    uploads.push({ path: p.path, signature: data.token, mimeType: VIDEO_MIME_BY_EXT[ext(p.name)] ?? "video/mp4" });
  }
  return { ok: true, resultToken, uploads };
}

const FinishInput = z.object({
  resultToken: z.string().min(20).max(64),
  path: z.string().min(1).max(500),
});

// One file has finished uploading: check it's one this upload was allowed to
// send and that what arrived is within the limits, then hand it to the worker.
export async function finishLinkFile(input: z.input<typeof FinishInput>): Promise<Result> {
  const parsed = FinishInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "That upload didn't look right" };
  const { resultToken, path } = parsed.data;
  const admin = createAdminClient();
  const { data: project } = await admin
    .from("video_projects")
    .select("id, client_id, public_uploads")
    .eq("public_token", resultToken)
    .maybeSingle();
  if (!project) return { ok: false, error: "Upload not found" };
  const allowed = ((project.public_uploads ?? []) as { path: string; name: string; size: number }[]).find(
    (u) => u.path === path
  );
  if (!allowed || !path.startsWith(`${project.client_id}/${project.id}/`)) {
    return { ok: false, error: "Upload path doesn't match" };
  }

  const { count: already } = await admin
    .from("video_assets")
    .select("id", { count: "exact", head: true })
    .eq("storage_path", path);
  if ((already ?? 0) > 0) return { ok: true };

  // What actually arrived (the signed token fixes the path, not the size).
  const folder = path.slice(0, path.lastIndexOf("/"));
  const file = path.slice(path.lastIndexOf("/") + 1);
  const { data: listed } = await admin.storage.from(ORIGINALS_BUCKET).list(folder, { search: file, limit: 5 });
  const obj = (listed ?? []).find((o) => o.name === file);
  const size = Number((obj?.metadata as { size?: number } | null)?.size ?? 0);
  if (!obj || size <= 0) return { ok: false, error: "The file didn't arrive. Please try again." };
  if (size > PUBLIC_MAX_BYTES || size > allowed.size * 1.01 + 1024) {
    await admin.storage.from(ORIGINALS_BUCKET).remove([path]);
    return { ok: false, error: `${allowed.name} is bigger than it said it was, so it wasn't kept.` };
  }

  const { error } = await admin.from("video_assets").insert({
    client_id: project.client_id,
    project_id: project.id,
    storage_path: path,
    original_filename: allowed.name,
    size_bytes: size,
    mime_type: VIDEO_MIME_BY_EXT[ext(allowed.name)] ?? "video/mp4",
    uploaded_by: null,
  });
  if (error) return { ok: false, error: "Couldn't save the upload. Please try again." };
  await pokeVideoWorker();
  return { ok: true };
}
