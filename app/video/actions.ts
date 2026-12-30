"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { getMemberAccess } from "@/lib/auth/permissions";
import { pokeVideoWorker } from "@/lib/video/worker";
import { cleanStyle } from "@/lib/video/textStyle";
import {
  BACKGROUND_MODES,
  ASPECTS,
  BRAND_BUCKET,
  BRAND_FONTS,
  CAPTION_STYLES,
  DERIVED_BUCKET,
  GRADES,
  LOGO_POSITIONS,
  MUSIC_BUCKET,
  MUSIC_EXTENSIONS,
  ORIGINALS_BUCKET,
  RETENTION_DAYS,
  TEXT_STYLES,
  TRANSITIONS,
  VIDEO_EXTENSIONS,
  VIDEO_MAX_BYTES,
} from "@/lib/video/types";

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

async function staff() {
  const access = await getMemberAccess();
  if (!access) throw new Error("Not allowed");
  return access;
}

const text = (max: number) => z.string().trim().max(max).default("");

const ProjectInput = z.object({
  clientId: z.coerce.number().int().positive(),
  name: z.string().trim().min(1, "Give the project a name").max(140),
  objective: z.string().trim().max(80).nullable().default(null),
  brief: text(5000),
  mustHave: text(3000),
  avoid: text(3000),
  keyMessages: text(2000),
  audience: text(1000),
  callToAction: text(200),
  extraNotes: text(3000),
  reelCount: z.number().int().min(1).max(20).nullable(),
  reelDurationS: z.number().int().min(5).max(600).nullable(),
  aspectRatio: z.enum(ASPECTS),
  stylePresetId: z.string().uuid().nullable(),
  allowReuse: z.boolean(),
  approvePlanFirst: z.boolean(),
});

export type ProjectInputT = z.input<typeof ProjectInput>;

function toRow(p: z.output<typeof ProjectInput>) {
  return {
    client_id: p.clientId,
    name: p.name,
    objective: p.objective || null,
    brief: p.brief,
    must_have: p.mustHave,
    avoid: p.avoid,
    key_messages: p.keyMessages,
    audience: p.audience,
    call_to_action: p.callToAction,
    extra_notes: p.extraNotes,
    reel_count: p.reelCount,
    reel_duration_s: p.reelDurationS,
    aspect_ratio: p.aspectRatio,
    style_preset_id: p.stylePresetId,
    allow_reuse: p.allowReuse,
    approve_plan_first: p.approvePlanFirst,
  };
}

export async function createVideoProject(input: ProjectInputT): Promise<Result<{ id: string }>> {
  const access = await staff();
  const parsed = ProjectInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the form" };

  const supabase = await createClient();
  const { data, error } = await supabase
    .from("video_projects")
    .insert({ ...toRow(parsed.data), created_by: access.userId })
    .select("id")
    .single();
  if (error || !data) return { ok: false, error: error?.message ?? "Could not create the project" };
  revalidatePath("/video");
  return { ok: true, id: data.id as string };
}

const SingleInput = z.object({
  clientId: z.coerce.number().int().positive(),
  name: z.string().trim().min(1, "Give the video a name").max(140),
});

// "Make one video": just a client, a name and footage. It's an ordinary
// project set up for one reel, using the client's saved shape and length,
// and the plan waits for approval before the video is made.
export async function createSingleVideo(input: z.input<typeof SingleInput>): Promise<Result<{ id: string }>> {
  const access = await staff();
  const parsed = SingleInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the form" };
  const { clientId, name } = parsed.data;
  const supabase = await createClient();
  // RLS: a team member only sees (and can use) their own clients.
  const { data: client } = await supabase.from("clients").select("id").eq("id", clientId).maybeSingle();
  if (!client) return { ok: false, error: "Pick one of your clients" };
  const { data: settings } = await supabase
    .from("video_client_settings")
    .select("default_aspect, default_duration_s")
    .eq("client_id", clientId)
    .maybeSingle();
  const aspect = (ASPECTS as readonly string[]).includes(String(settings?.default_aspect)) ? settings!.default_aspect : "9:16";
  const { data, error } = await supabase
    .from("video_projects")
    .insert({
      client_id: clientId,
      name,
      kind: "single",
      brief: "One short social media video made from the best moments of this footage.",
      reel_count: 1,
      reel_duration_s: Number(settings?.default_duration_s) || 30,
      aspect_ratio: aspect,
      allow_reuse: false,
      approve_plan_first: true,
      created_by: access.userId,
    })
    .select("id")
    .single();
  if (error || !data) return { ok: false, error: error?.message ?? "Could not start the video" };
  revalidatePath("/video");
  return { ok: true, id: data.id as string };
}

const UploadLinkInput = z.object({
  clientId: z.coerce.number().int().positive(),
  label: z.string().trim().max(120).default(""),
});

// Upload links: anyone holding the link can send footage for this client
// without signing in. Each upload waits for staff to approve its plan.
export async function createUploadLink(input: z.input<typeof UploadLinkInput>): Promise<Result<{ token: string }>> {
  const access = await staff();
  const parsed = UploadLinkInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Pick a client" };
  const supabase = await createClient();
  const { data: client } = await supabase.from("clients").select("id").eq("id", parsed.data.clientId).maybeSingle();
  if (!client) return { ok: false, error: "Pick one of your clients" };
  const { randomBytes } = await import("node:crypto");
  const token = randomBytes(16).toString("base64url");
  const { error } = await supabase.from("video_upload_links").insert({
    token,
    client_id: parsed.data.clientId,
    label: parsed.data.label,
    created_by: access.userId,
  });
  if (error) return { ok: false, error: error.message };
  revalidatePath("/video/links");
  return { ok: true, token };
}

export async function setUploadLinkActive(id: string, active: boolean): Promise<Result> {
  await staff();
  if (!z.string().uuid().safeParse(id).success) return { ok: false, error: "Link not found" };
  const supabase = await createClient();
  const { error } = await supabase.from("video_upload_links").update({ active }).eq("id", id);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/video/links");
  return { ok: true };
}

// Fields the brief-matching step reads. Changing any of them re-checks the
// footage against the brief (segment analysis itself is reused, so it's quick).
const BRIEF_FIELDS = [
  "objective",
  "brief",
  "must_have",
  "avoid",
  "key_messages",
  "audience",
  "call_to_action",
  "extra_notes",
] as const;

export async function updateVideoProject(id: string, input: ProjectInputT): Promise<Result> {
  await staff();
  const parsed = ProjectInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the form" };
  const supabase = await createClient();
  const { data: before } = await supabase
    .from("video_projects")
    .select(`brief_version, style_preset_id, ${BRIEF_FIELDS.join(", ")}`)
    .eq("id", id)
    .maybeSingle();
  if (!before) return { ok: false, error: "Project not found" };

  const row = toRow(parsed.data);
  const prev = before as unknown as Record<string, unknown> & {
    brief_version: number;
    style_preset_id: string | null;
  };
  const briefChanged = BRIEF_FIELDS.some((f) => (prev[f] ?? "") !== (row[f] ?? ""));
  const { error } = await supabase
    .from("video_projects")
    .update(briefChanged ? { ...row, brief_version: prev.brief_version + 1 } : row)
    .eq("id", id);
  if (error) return { ok: false, error: error.message };

  if (briefChanged) await queueBriefMatch(id);
  else if ((prev.style_preset_id ?? null) !== (row.style_preset_id ?? null)) await replanForNewStyle(id);
  revalidatePath(`/video/projects/${id}`);
  return { ok: true };
}

// A new style rewrites the whole story, so reels already planned are planned
// again in it (and made straight away unless the plan needs approval).
// Projects not planned yet just use the style when they are.
async function replanForNewStyle(projectId: string): Promise<void> {
  const supabase = await createClient();
  const { count } = await supabase
    .from("video_reels")
    .select("id", { count: "exact", head: true })
    .eq("project_id", projectId);
  if (count) await planReels({ projectId });
}

// Queue the brief match if the project has analysed footage. Caller has
// already checked the project is visible to this staff member.
async function queueBriefMatch(projectId: string): Promise<boolean> {
  const supabase = await createClient();
  const { count } = await supabase
    .from("video_assets")
    .select("id", { count: "exact", head: true })
    .eq("project_id", projectId)
    .not("analysed_at", "is", null);
  if (!count) return false;
  const admin = createAdminClient();
  const { error } = await admin.rpc("video_enqueue_match", { p_project: projectId });
  if (error) return false;
  await pokeVideoWorker();
  return true;
}

export async function recheckAgainstBrief(projectId: string): Promise<Result> {
  await staff();
  const supabase = await createClient();
  const { data: project } = await supabase
    .from("video_projects")
    .select("id, brief_version")
    .eq("id", projectId)
    .maybeSingle();
  if (!project) return { ok: false, error: "Project not found" };
  // New version so the re-run isn't deduped against a finished/failed one.
  await supabase
    .from("video_projects")
    .update({ brief_version: Number(project.brief_version) + 1 })
    .eq("id", projectId);
  const queued = await queueBriefMatch(projectId);
  if (!queued) return { ok: false, error: "No analysed footage yet" };
  revalidatePath(`/video/projects/${projectId}`);
  return { ok: true };
}

// Re-run a file whose analysis failed (ingest already succeeded).
export async function retryAnalysis(assetId: string): Promise<Result> {
  await staff();
  const supabase = await createClient();
  const { data: asset } = await supabase
    .from("video_assets")
    .select("id, project_id, status")
    .eq("id", assetId)
    .maybeSingle();
  if (!asset) return { ok: false, error: "File not found" };
  if (asset.status !== "ready") return { ok: false, error: "The file isn't ready yet" };
  const admin = createAdminClient();
  const { error } = await admin.rpc("video_enqueue_job", {
    p_kind: "analyse",
    p_dedupe: `analyse:${assetId}`,
    p_project: asset.project_id,
    p_asset: assetId,
  });
  if (error) return { ok: false, error: error.message };
  await pokeVideoWorker();
  if (asset.project_id) revalidatePath(`/video/projects/${asset.project_id}`);
  return { ok: true };
}

// Re-run every file in a project whose analysis failed (e.g. after Gemini
// ran out of credit and billing has been sorted).
export async function retryFailedAnalyses(projectId: string): Promise<Result<{ count: number }>> {
  await staff();
  const supabase = await createClient();
  const { data: assets } = await supabase
    .from("video_assets")
    .select("id")
    .eq("project_id", projectId)
    .eq("status", "ready")
    .is("analysed_at", null);
  const ids = (assets ?? []).map((a) => a.id);
  if (ids.length === 0) return { ok: true, count: 0 };
  const admin = createAdminClient();
  for (const id of ids) {
    const { error } = await admin.rpc("video_enqueue_job", {
      p_kind: "analyse",
      p_dedupe: `analyse:${id}`,
      p_project: projectId,
      p_asset: id,
    });
    if (error) return { ok: false, error: error.message };
  }
  await pokeVideoWorker();
  revalidatePath(`/video/projects/${projectId}`);
  return { ok: true, count: ids.length };
}

// Turn a file another 90° clockwise (camera held sideways and the automatic
// check got it wrong). The worker turns its thumbnails, resets the automatic
// framing and re-makes any reels that use it.
export async function rotateAsset(assetId: string): Promise<Result & { rotation?: number }> {
  await staff();
  const id = z.string().uuid().safeParse(assetId);
  if (!id.success) return { ok: false, error: "File not found" };
  const supabase = await createClient(); // RLS: staff only
  const { data: asset } = await supabase
    .from("video_assets")
    .select("id, project_id, status")
    .eq("id", id.data)
    .maybeSingle();
  if (!asset) return { ok: false, error: "File not found" };
  if (asset.status !== "ready") return { ok: false, error: "The file isn't ready yet" };
  const admin = createAdminClient();
  const { data, error } = await admin.rpc("video_rotate_asset", { p_asset: id.data });
  if (error) return { ok: false, error: error.message };
  if (data == null) return { ok: false, error: "Still turning this file — try again in a moment." };
  await pokeVideoWorker();
  if (asset.project_id) revalidatePath(`/video/projects/${asset.project_id}`);
  return { ok: true, rotation: Number(data) };
}

export async function archiveVideoProject(id: string): Promise<Result> {
  await staff();
  const supabase = await createClient();
  const { error } = await supabase.from("video_projects").update({ status: "archived" }).eq("id", id);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/video");
  return { ok: true };
}

// ── Footage ────────────────────────────────────────────────────────────────

const RegisterInput = z.object({
  projectId: z.string().uuid(),
  storagePath: z.string().min(1).max(500),
  filename: z.string().trim().min(1).max(300),
  sizeBytes: z.number().int().positive().max(VIDEO_MAX_BYTES),
  mimeType: z.string().max(100).nullable(),
});

// Called after the browser finishes uploading the original straight to
// Storage. Inserting the row enqueues the ingest job (DB trigger).
export async function registerVideoAsset(
  input: z.input<typeof RegisterInput>
): Promise<Result<{ id: string }>> {
  const access = await staff();
  const parsed = RegisterInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "That upload didn't look right" };
  const { projectId, storagePath, filename, sizeBytes, mimeType } = parsed.data;

  const ext = filename.split(".").pop()?.toLowerCase() ?? "";
  if (!(VIDEO_EXTENSIONS as readonly string[]).includes(ext)) {
    return { ok: false, error: "Only MP4, MOV and WebM videos are supported" };
  }

  const supabase = await createClient();
  const { data: project } = await supabase
    .from("video_projects")
    .select("id, client_id")
    .eq("id", projectId)
    .maybeSingle();
  if (!project) return { ok: false, error: "Project not found" };

  // The object must live under this project's folder — stops a crafted call
  // from registering someone else's file.
  if (!storagePath.startsWith(`${project.client_id}/${projectId}/`)) {
    return { ok: false, error: "Upload path doesn't match the project" };
  }

  const { data, error } = await supabase
    .from("video_assets")
    .insert({
      client_id: project.client_id,
      project_id: projectId,
      storage_path: storagePath,
      original_filename: filename,
      size_bytes: sizeBytes,
      mime_type: mimeType,
      uploaded_by: access.userId,
    })
    .select("id")
    .single();
  if (error || !data) return { ok: false, error: error?.message ?? "Could not save the upload" };

  await pokeVideoWorker();
  revalidatePath(`/video/projects/${projectId}`);
  return { ok: true, id: data.id as string };
}

export async function removeVideoAsset(assetId: string): Promise<Result> {
  await staff();
  const supabase = await createClient();
  const { data: asset } = await supabase
    .from("video_assets")
    .select("id, project_id, storage_path, proxy_path, thumbnail_path, original_deleted_at")
    .eq("id", assetId)
    .maybeSingle();
  if (!asset) return { ok: false, error: "File not found" };

  const { count } = await supabase
    .from("video_edit_decisions")
    .select("id", { count: "exact", head: true })
    .eq("asset_id", assetId);
  if ((count ?? 0) > 0) {
    return { ok: false, error: "This footage is used in a reel. Remove it from the reel first." };
  }

  const { error } = await supabase.from("video_assets").delete().eq("id", assetId);
  if (error) return { ok: false, error: error.message };

  // Files: staff checked above and the row was visible through RLS.
  const admin = createAdminClient();
  if (!asset.original_deleted_at) {
    await admin.storage.from(ORIGINALS_BUCKET).remove([asset.storage_path as string]);
  }
  const derived = [asset.proxy_path, asset.thumbnail_path].filter(Boolean) as string[];
  if (derived.length) await admin.storage.from(DERIVED_BUCKET).remove(derived);

  if (asset.project_id) revalidatePath(`/video/projects/${asset.project_id}`);
  return { ok: true };
}

export async function retryVideoAsset(assetId: string): Promise<Result> {
  await staff();
  const supabase = await createClient();
  const { data: asset } = await supabase
    .from("video_assets")
    .select("id, project_id, status")
    .eq("id", assetId)
    .maybeSingle();
  if (!asset) return { ok: false, error: "File not found" };
  if (asset.status !== "failed") return { ok: true };

  // Jobs are system-written (RLS gives staff read-only), so enqueue through
  // the service role after the visibility check above.
  const admin = createAdminClient();
  await admin.from("video_assets").update({ status: "uploaded", error: null }).eq("id", assetId);
  const { error } = await admin.rpc("video_enqueue_job", {
    p_kind: "ingest",
    p_dedupe: `ingest:${assetId}`,
    p_project: asset.project_id,
    p_asset: assetId,
  });
  if (error) return { ok: false, error: error.message };
  await pokeVideoWorker();
  if (asset.project_id) revalidatePath(`/video/projects/${asset.project_id}`);
  return { ok: true };
}

// ── Retention (90 days, with a backup prompt) ──────────────────────────────

const IdList = z.array(z.string().uuid()).min(1).max(200);

export async function keepOriginalsLonger(assetIds: string[]): Promise<Result> {
  await staff();
  const ids = IdList.safeParse(assetIds);
  if (!ids.success) return { ok: false, error: "Nothing selected" };
  const supabase = await createClient();
  const until = new Date(Date.now() + RETENTION_DAYS * 86400_000).toISOString();
  const { error } = await supabase
    .from("video_assets")
    .update({ retain_until: until })
    .in("id", ids.data)
    .is("original_deleted_at", null);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/video");
  return { ok: true };
}

export async function getOriginalDownloadLinks(
  assetIds: string[]
): Promise<Result<{ links: { id: string; filename: string; url: string }[] }>> {
  await staff();
  const ids = IdList.safeParse(assetIds);
  if (!ids.success) return { ok: false, error: "Nothing selected" };
  const supabase = await createClient();
  const { data } = await supabase
    .from("video_assets")
    .select("id, storage_path, original_filename")
    .in("id", ids.data)
    .is("original_deleted_at", null);
  const links: { id: string; filename: string; url: string }[] = [];
  for (const a of (data ?? []) as { id: string; storage_path: string; original_filename: string }[]) {
    const { data: s } = await supabase.storage
      .from(ORIGINALS_BUCKET)
      .createSignedUrl(a.storage_path, 60 * 60, { download: a.original_filename });
    if (s?.signedUrl) links.push({ id: a.id, filename: a.original_filename, url: s.signedUrl });
  }
  return { ok: true, links };
}

// ── Client video settings ──────────────────────────────────────────────────

const SettingsInput = z.object({
  clientId: z.number().int().positive(),
  tone: z.array(z.string().trim().min(1).max(40)).max(12),
  editingNotes: text(4000),
  avoidNotes: text(4000),
  defaultAspect: z.enum(ASPECTS),
  defaultDurationS: z.number().int().min(5).max(600).nullable(),
  keepNaturalAudio: z.boolean(),
});

export async function saveClientVideoSettings(input: z.input<typeof SettingsInput>): Promise<Result> {
  await staff();
  const parsed = SettingsInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the form" };
  const s = parsed.data;
  const supabase = await createClient();
  const { error } = await supabase.from("video_client_settings").upsert({
    client_id: s.clientId,
    tone: s.tone,
    editing_notes: s.editingNotes,
    avoid_notes: s.avoidNotes,
    default_aspect: s.defaultAspect,
    default_duration_s: s.defaultDurationS,
    keep_natural_audio: s.keepNaturalAudio,
  });
  if (error) return { ok: false, error: error.message };
  revalidatePath(`/video/clients/${s.clientId}`);
  return { ok: true };
}

export async function resetLearnedPreferences(clientId: number): Promise<Result> {
  await staff();
  const supabase = await createClient();
  const { error } = await supabase
    .from("video_client_settings")
    .update({ learned: {} })
    .eq("client_id", clientId);
  if (error) return { ok: false, error: error.message };
  revalidatePath(`/video/clients/${clientId}`);
  return { ok: true };
}

// ── Style presets ("trends") ───────────────────────────────────────────────

const PresetInput = z.object({
  id: z.string().uuid().nullable(),
  name: z.string().trim().min(1, "Name the style").max(80),
  description: text(500),
  pace: z.enum(["slow", "medium", "fast"]),
  avgShotS: z.number().min(0.3).max(20),
  exampleUrl: z
    .string()
    .trim()
    .max(500)
    .refine((v) => v === "" || /^https:\/\//i.test(v), "Example link must start with https://")
    .default(""),
  isTrend: z.boolean(),
  grade: z.enum(GRADES).default("natural"),
  transition: z.enum(TRANSITIONS).default("cut"),
  transitionS: z.number().min(0.1).max(1).default(0.3),
  textStyle: z.enum(TEXT_STYLES).default("bold_box"),
  matchShots: z.boolean().default(true),
});

export async function saveStylePreset(input: z.input<typeof PresetInput>): Promise<Result> {
  await staff();
  const parsed = PresetInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the form" };
  const p = parsed.data;
  const row = {
    name: p.name,
    description: p.description,
    pace: p.pace,
    avg_shot_s: p.avgShotS,
    example_url: p.exampleUrl || null,
    is_trend: p.isTrend,
    grade: p.grade,
    transition: p.transition,
    transition_s: p.transitionS,
    text_style: p.textStyle,
    match_shots: p.matchShots,
  };
  const supabase = await createClient();
  const { error } = p.id
    ? await supabase.from("video_style_presets").update(row).eq("id", p.id)
    : await supabase.from("video_style_presets").insert({ ...row, sort_order: 100 });
  if (error) return { ok: false, error: error.message };
  revalidatePath("/video/styles");
  return { ok: true };
}

export async function setStylePresetActive(id: string, active: boolean): Promise<Result> {
  await staff();
  const supabase = await createClient();
  const { error } = await supabase.from("video_style_presets").update({ active }).eq("id", id);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/video/styles");
  return { ok: true };
}

// Research drafts: approve to make a style pickable, reject to set it aside.
export async function reviewStylePreset(id: string, verdict: "approve" | "reject"): Promise<Result> {
  await staff();
  if (!z.string().uuid().safeParse(id).success) return { ok: false, error: "Style not found" };
  const supabase = await createClient(); // RLS: staff only
  const { error } = await supabase
    .from("video_style_presets")
    .update(verdict === "approve" ? { status: "approved", active: true } : { status: "rejected", active: false })
    .eq("id", id);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/video/styles");
  return { ok: true };
}

// Run the weekly trend research now (once per week; a second press while it
// runs does nothing). New styles arrive as drafts to review.
export async function researchTrendsNow(): Promise<Result> {
  await staff();
  const admin = createAdminClient(); // jobs are system-written; staff checked above
  const { error } = await admin.rpc("video_enqueue_trend_research");
  if (error) return { ok: false, error: error.message };
  await pokeVideoWorker();
  revalidatePath("/video/styles");
  return { ok: true };
}

// Give one reel its own style: the AI rebuilds it to the style's story,
// rewrites its words, and the reel is re-made.
export async function restyleReel(reelId: string, styleId: string): Promise<Result> {
  await staff();
  const ids = z.object({ reel: z.string().uuid(), style: z.string().uuid() }).safeParse({ reel: reelId, style: styleId });
  if (!ids.success) return { ok: false, error: "That didn't look right" };
  const supabase = await createClient(); // RLS: staff only
  const [{ data: reel }, { data: style }] = await Promise.all([
    supabase.from("video_reels").select("id, project_id").eq("id", ids.data.reel).maybeSingle(),
    supabase.from("video_style_presets").select("id, name").eq("id", ids.data.style)
      .eq("active", true).eq("status", "approved").maybeSingle(),
  ]);
  if (!reel) return { ok: false, error: "Reel not found" };
  if (!style) return { ok: false, error: "That style isn't available" };
  const admin = createAdminClient();
  const { error } = await admin.rpc("video_enqueue_restyle", { p_reel: reel.id, p_style: style.id });
  if (error) return { ok: false, error: error.message };
  await logFeedback({ project_id: reel.project_id, reel_id: reel.id, action: "instruction",
                      detail: { instruction: `Use the style "${style.name}"` } });
  await pokeVideoWorker();
  revalidatePath(`/video/projects/${reel.project_id}`);
  revalidatePath(`/video/projects/${reel.project_id}/reels/${reel.id}`);
  return { ok: true };
}

// ── Reel planning ──────────────────────────────────────────────────────────

const PlanInput = z.object({
  projectId: z.string().uuid(),
  instruction: z.string().trim().max(1000).default(""),
  forceCount: z.boolean().default(false),
});

// Plan (or re-plan) the reels. Replaces the current plan when it runs.
export async function planReels(input: z.input<typeof PlanInput>): Promise<Result> {
  await staff();
  const parsed = PlanInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "That didn't look right" };
  const { projectId, instruction, forceCount } = parsed.data;

  const supabase = await createClient();
  const { data: project } = await supabase
    .from("video_projects")
    .select("id, status, brief_version, analysis")
    .eq("id", projectId)
    .maybeSingle();
  if (!project) return { ok: false, error: "Project not found" };
  const analysis = (project.analysis ?? {}) as { brief_version?: number; requirements?: unknown };
  if (!analysis.requirements) return { ok: false, error: "Wait for the footage check to finish first" };
  if (analysis.brief_version !== project.brief_version) {
    return { ok: false, error: "The brief changed. Re-check the footage against it first" };
  }

  // Jobs are system-written: enqueue via the service role after the RLS check.
  const admin = createAdminClient();
  const { error } = await admin.rpc("video_enqueue_plan", {
    p_project: projectId,
    p_payload: { instruction, force_count: forceCount },
  });
  if (error) return { ok: false, error: error.message };
  await supabase
    .from("video_projects")
    .update({ status: "planning", status_message: "Planning your reels" })
    .eq("id", projectId);
  if (instruction) await logFeedback({ project_id: projectId, action: "instruction", detail: { instruction } });
  await pokeVideoWorker();
  revalidatePath(`/video/projects/${projectId}`);
  return { ok: true };
}

// Approve the plan (when approval is on) and make every reel that isn't made yet.
export async function makeReels(projectId: string): Promise<Result> {
  await staff();
  const supabase = await createClient();
  const { count } = await supabase
    .from("video_reels")
    .select("id", { count: "exact", head: true })
    .eq("project_id", projectId);
  if (!count) return { ok: false, error: "There's no plan yet" };
  const { error } = await supabase
    .from("video_projects")
    .update({ plan_approved_at: new Date().toISOString() })
    .eq("id", projectId);
  if (error) return { ok: false, error: error.message };
  // Jobs are system-written: enqueue via the service role after the RLS check.
  const admin = createAdminClient();
  const { error: qErr } = await admin.rpc("video_enqueue_project_renders", { p_project: projectId });
  if (qErr) return { ok: false, error: qErr.message };
  await pokeVideoWorker();
  revalidatePath(`/video/projects/${projectId}`);
  return { ok: true };
}

export async function approvePlan(projectId: string): Promise<Result> {
  return makeReels(projectId);
}

// Make one reel again (after edits, or to retry a failure).
export async function remakeReel(reelId: string): Promise<Result> {
  await staff();
  const supabase = await createClient();
  const { data: reel } = await supabase
    .from("video_reels")
    .select("id, project_id, version, status")
    .eq("id", reelId)
    .maybeSingle();
  if (!reel) return { ok: false, error: "Reel not found" };
  if (reel.status === "queued" || reel.status === "rendering") return { ok: true };
  // New version: any older render still running is discarded by the worker.
  await supabase
    .from("video_reels")
    .update({ version: Number(reel.version) + 1 })
    .eq("id", reelId);
  const admin = createAdminClient();
  const { error } = await admin.rpc("video_enqueue_render", { p_reel: reelId });
  if (error) return { ok: false, error: error.message };
  await supabase
    .from("video_projects")
    .update({ status: "generating", status_message: "Making your reels", plan_approved_at: new Date().toISOString() })
    .eq("id", reel.project_id);
  await pokeVideoWorker();
  revalidatePath(`/video/projects/${reel.project_id}`);
  return { ok: true };
}

// A reel's plan changed: its made video (if any) is now out of date. The old
// video stays viewable until it's made again.
async function reelChanged(reelId: string, projectId: string) {
  const supabase = await createClient();
  const { data: r } = await supabase.from("video_reels").select("version").eq("id", reelId).maybeSingle();
  if (r) {
    await supabase
      .from("video_reels")
      .update({ version: Number(r.version) + 1, status: "planned", error: null })
      .eq("id", reelId);
  }
  revalidatePath(`/video/projects/${projectId}`);
  revalidatePath(`/video/projects/${projectId}/reels/${reelId}`);
}

const ReelTextInput = z.object({
  reelId: z.string().uuid(),
  hookText: z.string().trim().max(80),
  ctaText: z.string().trim().max(80),
  showText: z.boolean(),
});

// Review/edit the AI's on-screen text, and choose whether it's shown.
export async function saveReelText(input: z.input<typeof ReelTextInput>): Promise<Result> {
  await staff();
  const parsed = ReelTextInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the text" };
  const { reelId, hookText, ctaText, showText } = parsed.data;
  const supabase = await createClient();
  const { data: reel } = await supabase
    .from("video_reels")
    .select("id, project_id, settings")
    .eq("id", reelId)
    .maybeSingle();
  if (!reel) return { ok: false, error: "Reel not found" };
  const before = (reel.settings ?? {}) as Record<string, unknown>;
  const settings = { ...before, hook_text: hookText, cta_text: ctaText, show_text: showText };
  const { error } = await supabase.from("video_reels").update({ settings }).eq("id", reelId);
  if (error) return { ok: false, error: error.message };
  const changed =
    before.hook_text !== hookText || before.cta_text !== ctaText || Boolean(before.show_text) !== showText;
  if (changed) {
    await logFeedback({
      project_id: reel.project_id,
      reel_id: reelId,
      action: "text_edited",
      detail: { hook_text: hookText, cta_text: ctaText, show_text: showText },
    });
    await reelChanged(reelId, reel.project_id);
  }
  return { ok: true };
}

const ShotTextsInput = z.object({
  reelId: z.string().uuid(),
  showText: z.boolean(),
  texts: z
    .array(z.object({ decisionId: z.string().uuid(), text: z.string().trim().max(80, "Keep each line under 80 characters") }))
    .max(100),
  remake: z.boolean().default(false),
});

// Edit the text over every shot at once. The reel becomes a "story" reel
// (each shot shows its own line); the opening and closing lines are kept in
// step with the first and last shot so clearing one really removes it.
export async function saveShotTexts(input: z.input<typeof ShotTextsInput>): Promise<Result> {
  await staff();
  const parsed = ShotTextsInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the text" };
  const { reelId, showText, texts, remake } = parsed.data;
  const supabase = await createClient();
  const { data: reel } = await supabase
    .from("video_reels")
    .select("id, project_id, settings")
    .eq("id", reelId)
    .maybeSingle();
  if (!reel) return { ok: false, error: "Reel not found" };
  const { data: rows, error: rowsError } = await supabase
    .from("video_edit_decisions")
    .select("id, position, text_overlay")
    .eq("reel_id", reelId)
    .order("position");
  if (rowsError) return { ok: false, error: rowsError.message };
  const shots = rows ?? [];
  const wanted = new Map(texts.map((t) => [t.decisionId, t.text]));
  if (shots.length !== wanted.size || !shots.every((r) => wanted.has(r.id))) {
    return { ok: false, error: "The shots changed while you were typing. Refresh the page and try again." };
  }

  let changed = false;
  for (const r of shots) {
    const overlay = (r.text_overlay ?? {}) as Record<string, unknown>;
    const next = wanted.get(r.id) ?? "";
    if (String(overlay.text ?? "").trim() === next) continue;
    const { error } = await supabase
      .from("video_edit_decisions")
      .update({ text_overlay: { ...overlay, text: next || null } })
      .eq("id", r.id);
    if (error) return { ok: false, error: error.message };
    changed = true;
  }

  const before = (reel.settings ?? {}) as Record<string, unknown>;
  const first = wanted.get(shots[0]?.id ?? "") ?? "";
  const last = wanted.get(shots[shots.length - 1]?.id ?? "") ?? "";
  const settings = { ...before, show_text: showText, text_mode: "story", hook_text: first, cta_text: last };
  if (
    Boolean(before.show_text) !== showText ||
    before.text_mode !== "story" ||
    (before.hook_text ?? "") !== first ||
    (before.cta_text ?? "") !== last
  ) {
    const { error } = await supabase.from("video_reels").update({ settings }).eq("id", reelId);
    if (error) return { ok: false, error: error.message };
    changed = true;
  }

  if (changed) {
    await logFeedback({
      project_id: reel.project_id,
      reel_id: reelId,
      action: "text_edited",
      detail: { show_text: showText, texts: shots.map((r) => wanted.get(r.id) ?? "") },
    });
    await reelChanged(reelId, reel.project_id);
  }
  if (remake) return remakeReel(reelId);
  return { ok: true };
}

const ReelLookInput = z.object({
  reelId: z.string().uuid(),
  // null = follow the project's style
  grade: z.enum(GRADES).nullable(),
  transition: z.enum(TRANSITIONS).nullable(),
});

// Override the style's colour grade / transitions for one reel.
export async function saveReelLook(input: z.input<typeof ReelLookInput>): Promise<Result> {
  await staff();
  const parsed = ReelLookInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the look" };
  const { reelId, grade, transition } = parsed.data;
  const supabase = await createClient();
  const { data: reel } = await supabase
    .from("video_reels")
    .select("id, project_id, status, settings")
    .eq("id", reelId)
    .maybeSingle();
  if (!reel) return { ok: false, error: "Reel not found" };
  if (reel.status === "queued" || reel.status === "rendering") {
    return { ok: false, error: "Wait for this reel to finish being made, then change the look." };
  }
  const before = (reel.settings ?? {}) as Record<string, unknown>;
  const prev = (before.look ?? {}) as { grade?: string; transition?: string };
  const look: Record<string, string> = {};
  if (grade) look.grade = grade;
  if (transition) look.transition = transition;
  if ((prev.grade ?? null) === (grade ?? null) && (prev.transition ?? null) === (transition ?? null)) {
    return { ok: true };
  }
  const settings = { ...before, look };
  const { error } = await supabase.from("video_reels").update({ settings }).eq("id", reelId);
  if (error) return { ok: false, error: error.message };
  await logFeedback({ project_id: reel.project_id, reel_id: reelId, action: "look_changed", detail: look });
  await reelChanged(reelId, reel.project_id);
  return { ok: true };
}

async function logFeedback(row: {
  project_id: string;
  reel_id?: string | null;
  segment_id?: string | null;
  action: string;
  detail?: Record<string, unknown>;
}) {
  const supabase = await createClient();
  const { data: p } = await supabase.from("video_projects").select("client_id").eq("id", row.project_id).maybeSingle();
  if (!p) return;
  // Feeds per-client learned preferences (rejected footage etc.). Best effort.
  await supabase.from("video_feedback").insert({ ...row, client_id: p.client_id, detail: row.detail ?? {} });
}

export async function removeReel(reelId: string): Promise<Result> {
  await staff();
  const supabase = await createClient();
  const { data: reel } = await supabase
    .from("video_reels")
    .select("id, project_id, title, render_path, thumbnail_path")
    .eq("id", reelId)
    .maybeSingle();
  if (!reel) return { ok: false, error: "Reel not found" };
  const { error } = await supabase.from("video_reels").delete().eq("id", reelId);
  if (error) return { ok: false, error: error.message };
  // Its made video: staff checked and the row was visible through RLS.
  const files = [reel.render_path, reel.thumbnail_path].filter(Boolean) as string[];
  if (files.length) await createAdminClient().storage.from(DERIVED_BUCKET).remove(files);
  await logFeedback({ project_id: reel.project_id, action: "reel_removed", detail: { title: reel.title } });
  revalidatePath(`/video/projects/${reel.project_id}`);
  return { ok: true };
}

export async function removeShot(decisionId: string): Promise<Result> {
  await staff();
  const supabase = await createClient();
  const { data: d } = await supabase
    .from("video_edit_decisions")
    .select("id, reel_id, segment_id, video_reels!inner(project_id)")
    .eq("id", decisionId)
    .maybeSingle();
  if (!d) return { ok: false, error: "Shot not found" };
  const projectId = (d.video_reels as unknown as { project_id: string }).project_id;
  const { error } = await supabase.from("video_edit_decisions").delete().eq("id", decisionId);
  if (error) return { ok: false, error: error.message };
  await logFeedback({ project_id: projectId, reel_id: d.reel_id, segment_id: d.segment_id, action: "removed" });
  await reelChanged(d.reel_id, projectId);
  return { ok: true };
}

// ── Reel editor ────────────────────────────────────────────────────────────
// Every manual edit is a plain row change; the reel is then "changed since
// made" until someone presses Make again. Each edit is logged as feedback for
// the client's learned preferences.

type DecisionCtx = {
  id: string;
  reel_id: string;
  position: number;
  locked: boolean;
  segment_id: string | null;
  asset_id: string;
  src_start_s: number;
  src_end_s: number;
  project_id: string;
};

async function loadDecision(decisionId: string): Promise<DecisionCtx | null> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("video_edit_decisions")
    .select("id, reel_id, position, locked, segment_id, asset_id, src_start_s, src_end_s, video_reels!inner(project_id)")
    .eq("id", decisionId)
    .maybeSingle();
  if (!data) return null;
  return {
    ...(data as unknown as Omit<DecisionCtx, "project_id">),
    src_start_s: Number(data.src_start_s),
    src_end_s: Number(data.src_end_s),
    project_id: (data.video_reels as unknown as { project_id: string }).project_id,
  };
}

const Uuid = z.string().uuid();

export async function moveShot(decisionId: string, toIndex: number): Promise<Result> {
  await staff();
  const d = await loadDecision(decisionId);
  if (!d) return { ok: false, error: "Shot not found" };
  const supabase = await createClient();
  const { data: rows } = await supabase
    .from("video_edit_decisions")
    .select("id")
    .eq("reel_id", d.reel_id)
    .order("position");
  const ids = (rows ?? []).map((r) => r.id as string);
  const from = ids.indexOf(decisionId);
  const to = Math.max(0, Math.min(ids.length - 1, Math.trunc(toIndex)));
  if (from === -1 || from === to) return { ok: true };
  ids.splice(to, 0, ids.splice(from, 1)[0]);
  for (let i = 0; i < ids.length; i++) {
    await supabase.from("video_edit_decisions").update({ position: i }).eq("id", ids[i]);
  }
  await logFeedback({ project_id: d.project_id, reel_id: d.reel_id, segment_id: d.segment_id, action: "reordered", detail: { from, to } });
  await reelChanged(d.reel_id, d.project_id);
  return { ok: true };
}

const TrimInput = z.object({
  decisionId: Uuid,
  startS: z.number().min(0),
  endS: z.number().positive(),
});

// Trim within the source file: shots may grow beyond the AI's moment.
export async function trimShot(input: z.input<typeof TrimInput>): Promise<Result> {
  await staff();
  const parsed = TrimInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the start and end times" };
  const { decisionId, startS, endS } = parsed.data;
  const d = await loadDecision(decisionId);
  if (!d) return { ok: false, error: "Shot not found" };
  if (d.locked) return { ok: false, error: "Unlock this shot to change it" };
  const supabase = await createClient();
  const { data: asset } = await supabase.from("video_assets").select("duration_s").eq("id", d.asset_id).maybeSingle();
  const max = Number(asset?.duration_s ?? endS);
  const a = Math.max(0, Math.min(startS, max));
  const b = Math.max(0, Math.min(endS, max));
  if (b - a < 0.5) return { ok: false, error: "A shot must be at least half a second" };
  if (b - a > 60) return { ok: false, error: "A shot can be at most 60 seconds" };
  const { error } = await supabase
    .from("video_edit_decisions")
    .update({ src_start_s: Math.round(a * 1000) / 1000, src_end_s: Math.round(b * 1000) / 1000 })
    .eq("id", decisionId);
  if (error) return { ok: false, error: error.message };
  await logFeedback({
    project_id: d.project_id,
    reel_id: d.reel_id,
    segment_id: d.segment_id,
    action: "trimmed",
    detail: { before: [d.src_start_s, d.src_end_s], after: [a, b] },
  });
  await reelChanged(d.reel_id, d.project_id);
  return { ok: true };
}

// A moment from this project's footage, with its suggested fixes.
async function loadProjectSegment(segmentId: string, projectId: string) {
  const supabase = await createClient();
  const { data } = await supabase
    .from("video_segments")
    .select("id, asset_id, start_s, end_s, fixable, video_assets!inner(project_id)")
    .eq("id", segmentId)
    .maybeSingle();
  if (!data) return null;
  if ((data.video_assets as unknown as { project_id: string }).project_id !== projectId) return null;
  return {
    id: data.id as string,
    asset_id: data.asset_id as string,
    start_s: Number(data.start_s),
    end_s: Number(data.end_s),
    fixable: (data.fixable ?? []) as string[],
  };
}

function fixesFor(fixable: string[]) {
  return Object.fromEntries(fixable.filter((f) => ["stabilise", "brighten", "sharpen"].includes(f)).map((f) => [f, true]));
}

export async function replaceShot(decisionId: string, segmentId: string): Promise<Result> {
  await staff();
  if (!Uuid.safeParse(segmentId).success) return { ok: false, error: "Pick a moment" };
  const d = await loadDecision(decisionId);
  if (!d) return { ok: false, error: "Shot not found" };
  if (d.locked) return { ok: false, error: "Unlock this shot to replace it" };
  const seg = await loadProjectSegment(segmentId, d.project_id);
  if (!seg) return { ok: false, error: "That moment isn't in this project's footage" };
  // Same length as before where the new moment allows it, centred.
  const want = d.src_end_s - d.src_start_s;
  const len = Math.max(0.5, Math.min(want, seg.end_s - seg.start_s));
  const start = seg.start_s + (seg.end_s - seg.start_s - len) / 2;
  const supabase = await createClient();
  const { error } = await supabase
    .from("video_edit_decisions")
    .update({
      segment_id: seg.id,
      asset_id: seg.asset_id,
      src_start_s: Math.round(start * 1000) / 1000,
      src_end_s: Math.round((start + len) * 1000) / 1000,
      crop: {},
      enhance: fixesFor(seg.fixable),
    })
    .eq("id", decisionId);
  if (error) return { ok: false, error: error.message };
  await logFeedback({
    project_id: d.project_id,
    reel_id: d.reel_id,
    segment_id: d.segment_id,
    action: "replaced",
    detail: { with_segment: seg.id },
  });
  await reelChanged(d.reel_id, d.project_id);
  return { ok: true };
}

export async function addShot(reelId: string, segmentId: string): Promise<Result> {
  await staff();
  if (!Uuid.safeParse(reelId).success || !Uuid.safeParse(segmentId).success) return { ok: false, error: "Pick a moment" };
  const supabase = await createClient();
  const { data: reel } = await supabase.from("video_reels").select("id, project_id").eq("id", reelId).maybeSingle();
  if (!reel) return { ok: false, error: "Reel not found" };
  const seg = await loadProjectSegment(segmentId, reel.project_id);
  if (!seg) return { ok: false, error: "That moment isn't in this project's footage" };
  const { data: last } = await supabase
    .from("video_edit_decisions")
    .select("position")
    .eq("reel_id", reelId)
    .order("position", { ascending: false })
    .limit(1)
    .maybeSingle();
  const { data: project } = await supabase.from("video_projects").select("client_id").eq("id", reel.project_id).maybeSingle();
  const { data: clientSettings } = project
    ? await supabase.from("video_client_settings").select("keep_natural_audio").eq("client_id", project.client_id).maybeSingle()
    : { data: null };
  const keepAudio = clientSettings?.keep_natural_audio ?? true;
  const len = Math.min(3, seg.end_s - seg.start_s);
  const start = seg.start_s + (seg.end_s - seg.start_s - len) / 2;
  const { error } = await supabase.from("video_edit_decisions").insert({
    reel_id: reelId,
    position: (last?.position ?? -1) + 1,
    segment_id: seg.id,
    asset_id: seg.asset_id,
    src_start_s: Math.round(start * 1000) / 1000,
    src_end_s: Math.round((start + len) * 1000) / 1000,
    enhance: fixesFor(seg.fixable),
    audio: { keep: keepAudio, gain: 1 },
    transition: { type: "cut" },
    text_overlay: { role: "build" },
  });
  if (error) return { ok: false, error: error.message };
  await logFeedback({ project_id: reel.project_id, reel_id: reelId, segment_id: seg.id, action: "added" });
  await reelChanged(reelId, reel.project_id);
  return { ok: true };
}

const ShotSettingsInput = z.object({
  decisionId: Uuid,
  locked: z.boolean().optional(),
  audio: z.object({ keep: z.boolean(), gain: z.number().min(0).max(2) }).optional(),
  enhance: z
    .object({ stabilise: z.boolean(), brighten: z.boolean(), sharpen: z.boolean() })
    .optional(),
  framing: z
    .object({ cx: z.number().min(0).max(1), cy: z.number().min(0).max(1), zoom: z.number().min(1).max(2) })
    .optional(),
  autoFraming: z.boolean().optional(), // back to automatic subject framing
});

// Lock (approve), sound, fixes and framing for one shot.
export async function updateShot(input: z.input<typeof ShotSettingsInput>): Promise<Result> {
  await staff();
  const parsed = ShotSettingsInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "That setting didn't look right" };
  const { decisionId, locked, audio, enhance, autoFraming } = parsed.data;
  const framing = parsed.data.framing;
  const d = await loadDecision(decisionId);
  if (!d) return { ok: false, error: "Shot not found" };
  if (d.locked && locked !== false && (audio || enhance || framing || autoFraming)) {
    return { ok: false, error: "Unlock this shot to change it" };
  }
  const values: Record<string, unknown> = {};
  if (locked !== undefined) values.locked = locked;
  if (audio) values.audio = audio;
  if (enhance) values.enhance = Object.fromEntries(Object.entries(enhance).filter(([, v]) => v));
  if (framing) {
    values.crop = { cx0: framing.cx, cy0: framing.cy, cx1: framing.cx, cy1: framing.cy, zoom: framing.zoom, auto: false };
  } else if (autoFraming) {
    values.crop = {}; // the worker re-tracks the subject on the next make
  }
  if (Object.keys(values).length === 0) return { ok: true };
  const supabase = await createClient();
  const { error } = await supabase.from("video_edit_decisions").update(values).eq("id", decisionId);
  if (error) return { ok: false, error: error.message };
  await logFeedback({
    project_id: d.project_id,
    reel_id: d.reel_id,
    segment_id: d.segment_id,
    action:
      locked !== undefined ? (locked ? "locked" : "unlocked") : framing || autoFraming ? "reframed" : audio ? "audio" : "fixes",
    detail: values,
  });
  // Locking alone doesn't change the video.
  if (audio || enhance || framing || autoFraming) await reelChanged(d.reel_id, d.project_id);
  else revalidatePath(`/video/projects/${d.project_id}/reels/${d.reel_id}`);
  return { ok: true };
}

const ReelSoundInput = z.object({ reelId: Uuid, keep: z.boolean() });

// Turn every shot's own sound off (or back on) in one go. Locked shots are
// left as they are.
export async function setReelSound(input: z.input<typeof ReelSoundInput>): Promise<Result> {
  await staff();
  const parsed = ReelSoundInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "That setting didn't look right" };
  const { reelId, keep } = parsed.data;
  const supabase = await createClient(); // RLS-scoped
  const { data: reel } = await supabase.from("video_reels").select("id, project_id").eq("id", reelId).maybeSingle();
  if (!reel) return { ok: false, error: "Reel not found" };
  const { data: rows, error } = await supabase
    .from("video_edit_decisions")
    .select("id, audio")
    .eq("reel_id", reelId)
    .eq("locked", false);
  if (error) return { ok: false, error: error.message };
  const change = (rows ?? []).filter((r) => ((r.audio as { keep?: boolean } | null)?.keep !== false) !== keep);
  for (const r of change) {
    const gain = Number((r.audio as { gain?: number } | null)?.gain ?? 1);
    const { error: e } = await supabase
      .from("video_edit_decisions")
      .update({ audio: { keep, gain: keep && gain < 0.05 ? 1 : gain } })
      .eq("id", r.id);
    if (e) return { ok: false, error: e.message };
  }
  if (change.length === 0) return { ok: true };
  await logFeedback({
    project_id: reel.project_id,
    reel_id: reelId,
    segment_id: null,
    action: "audio",
    detail: { all: true, keep, shots: change.length },
  });
  await reelChanged(reelId, reel.project_id);
  return { ok: true };
}

const BackgroundInput = z.object({
  decisionId: Uuid,
  background: z
    .object({
      mode: z.enum(BACKGROUND_MODES),
      colour: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
      image_path: z.string().max(300).optional(),
      keep_below: z.number().min(0.03).max(0.97).nullable().optional(),
    })
    .nullable(),
  applyToAll: z.boolean().default(false),
});

// Remove/replace a shot's background (blur, solid colour or a picture). The
// cut-out runs on the worker's GPU only when someone asks for it here; the
// cut-out is kept per trim, so changing the colour or picture is quick.
export async function saveShotBackground(
  input: z.input<typeof BackgroundInput>
): Promise<Result<{ count: number }>> {
  await staff();
  const parsed = BackgroundInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "That background didn't look right" };
  const { decisionId, background, applyToAll } = parsed.data;
  const d = await loadDecision(decisionId);
  if (!d) return { ok: false, error: "Shot not found" };
  const supabase = await createClient(); // RLS-scoped
  const { data: proj } = await supabase
    .from("video_projects")
    .select("client_id")
    .eq("id", d.project_id)
    .maybeSingle();
  if (!proj) return { ok: false, error: "Project not found" };
  let chosen: Record<string, unknown> | null = null;
  if (background) {
    chosen = { mode: background.mode };
    if (background.mode === "colour") chosen.colour = (background.colour ?? "#FFFFFF").toUpperCase();
    if (background.mode === "image") {
      const path = background.image_path ?? "";
      if (!path.startsWith(`${proj.client_id}/backgrounds/`) || path.includes("..")) {
        return { ok: false, error: "Choose a picture to put behind the subject" };
      }
      chosen.image_path = path;
    }
    if (background.keep_below != null) chosen.keep_below = Math.round(background.keep_below * 1000) / 1000;
  }
  const { data: rows } = applyToAll
    ? await supabase.from("video_edit_decisions").select("id, locked, background").eq("reel_id", d.reel_id)
    : await supabase.from("video_edit_decisions").select("id, locked, background").eq("id", decisionId);
  const targets = (rows ?? []).filter((r) => r.id === decisionId || !r.locked);
  if (targets.length === 0) return { ok: false, error: "Shot not found" };
  if (!applyToAll && d.locked) return { ok: false, error: "Unlock this shot to change it" };
  const admin = createAdminClient();
  for (const r of targets) {
    const old = (r.background ?? {}) as { matte?: unknown; keep_below?: unknown };
    // The keep line belongs to this shot's framing: other shots keep their own.
    let mine = chosen;
    if (chosen && r.id !== decisionId) {
      const { keep_below: _line, ...rest } = chosen;
      mine = typeof old.keep_below === "number" ? { ...rest, keep_below: old.keep_below } : rest;
    }
    // Keep the stored cut-out so it can be re-used (it's keyed by the trim).
    const value = mine ? { ...mine, ...(old.matte ? { matte: old.matte } : {}) } : old.matte ? { matte: old.matte } : {};
    const { error } = await supabase.from("video_edit_decisions").update({ background: value }).eq("id", r.id);
    if (error) return { ok: false, error: error.message };
    if (chosen) {
      // r.id came from the RLS-scoped read above, so this is the viewer's own shot.
      const { error: qErr } = await admin.rpc("video_enqueue_matte", { p_decision: r.id });
      if (qErr) return { ok: false, error: qErr.message };
    }
  }
  await logFeedback({
    project_id: d.project_id,
    reel_id: d.reel_id,
    segment_id: d.segment_id,
    action: "background",
    detail: { background: chosen, all: applyToAll },
  });
  if (chosen) await pokeVideoWorker();
  await reelChanged(d.reel_id, d.project_id);
  return { ok: true, count: targets.length };
}

const AiEditInput = z.object({
  reelId: Uuid,
  instruction: z.string().trim().min(3, "Tell the AI what to change").max(1000),
});

// "Make it faster", "replace the opening shot"… Runs on the worker; locked
// shots are kept exactly; the reel is re-made automatically.
export async function aiEditReel(input: z.input<typeof AiEditInput>): Promise<Result> {
  await staff();
  const parsed = AiEditInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the request" };
  const { reelId, instruction } = parsed.data;
  const supabase = await createClient();
  const { data: reel } = await supabase.from("video_reels").select("id, project_id, status").eq("id", reelId).maybeSingle();
  if (!reel) return { ok: false, error: "Reel not found" };
  if (reel.status === "queued" || reel.status === "rendering") {
    return { ok: false, error: "Wait for this reel to finish being made first" };
  }
  const admin = createAdminClient();
  const { error } = await admin.rpc("video_enqueue_edit", { p_reel: reelId, p_instruction: instruction });
  if (error) return { ok: false, error: error.message };
  await pokeVideoWorker();
  revalidatePath(`/video/projects/${reel.project_id}/reels/${reelId}`);
  return { ok: true };
}

// ── Music ──────────────────────────────────────────────────────────────────

const MusicInput = z.object({
  clientId: z.number().int().positive().nullable(), // null = house library
  storagePath: z.string().min(3).max(300),
  filename: z.string().min(1).max(300),
  sizeBytes: z.number().int().positive(),
  mimeType: z.string().max(100).nullable(),
  title: z.string().trim().min(1, "Give the track a title").max(120),
  artist: z.string().trim().max(120).default(""),
  mood: z.array(z.string().trim().min(1).max(30)).max(8).default([]),
  rightsNote: z
    .string()
    .trim()
    .min(3, "Say where the licence comes from, e.g. 'Epidemic Sound subscription'")
    .max(300),
});

// Called after the browser uploads the file straight to Storage. Inserting
// the row queues the worker to read its tempo and beats.
export async function registerMusicTrack(input: z.input<typeof MusicInput>): Promise<Result<{ id: string }>> {
  const access = await staff();
  const parsed = MusicInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the form" };
  const m = parsed.data;
  const ext = m.filename.split(".").pop()?.toLowerCase() ?? "";
  if (!(MUSIC_EXTENSIONS as readonly string[]).includes(ext)) {
    return { ok: false, error: "Use an MP3, WAV, M4A, AAC, FLAC or OGG file" };
  }
  const folder = m.clientId == null ? "house" : String(m.clientId);
  if (!m.storagePath.startsWith(`${folder}/`)) return { ok: false, error: "Upload path doesn't match" };
  const supabase = await createClient();
  if (m.clientId != null) {
    const { data: c } = await supabase.from("clients").select("id").eq("id", m.clientId).maybeSingle();
    if (!c) return { ok: false, error: "Client not found" };
  }
  const { data, error } = await supabase
    .from("video_music_tracks")
    .insert({
      client_id: m.clientId,
      title: m.title,
      artist: m.artist,
      mood: m.mood,
      rights_note: m.rightsNote,
      storage_path: m.storagePath,
      mime_type: m.mimeType,
      size_bytes: m.sizeBytes,
      uploaded_by: access.userId,
    })
    .select("id")
    .single();
  if (error || !data) return { ok: false, error: error?.message ?? "Could not save the track" };
  await pokeVideoWorker();
  revalidatePath("/video/music");
  return { ok: true, id: data.id as string };
}

export async function setMusicTrackActive(id: string, active: boolean): Promise<Result> {
  await staff();
  const supabase = await createClient();
  const { error } = await supabase.from("video_music_tracks").update({ active }).eq("id", id);
  if (error) return { ok: false, error: error.message };
  revalidatePath("/video/music");
  return { ok: true };
}

export async function retryMusicTrack(id: string): Promise<Result> {
  await staff();
  const supabase = await createClient();
  const { error } = await supabase
    .from("video_music_tracks")
    .update({ status: "uploaded", error: null })
    .eq("id", id)
    .eq("status", "failed");
  if (error) return { ok: false, error: error.message };
  await pokeVideoWorker();
  revalidatePath("/video/music");
  return { ok: true };
}

// Deletes the file too. Projects using it fall back to no music (FK set null);
// reels that chose it by hand simply render without it.
export async function deleteMusicTrack(id: string): Promise<Result> {
  await staff();
  const supabase = await createClient();
  const { data: t } = await supabase.from("video_music_tracks").select("id, storage_path").eq("id", id).maybeSingle();
  if (!t) return { ok: true };
  const { error } = await supabase.from("video_music_tracks").delete().eq("id", id);
  if (error) return { ok: false, error: error.message };
  await supabase.storage.from(MUSIC_BUCKET).remove([t.storage_path as string]);
  revalidatePath("/video/music");
  return { ok: true };
}

async function trackAllowed(trackId: string, clientId: number): Promise<boolean> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("video_music_tracks")
    .select("id, client_id")
    .eq("id", trackId)
    .maybeSingle();
  return Boolean(data && (data.client_id == null || Number(data.client_id) === clientId));
}

const ProjectMusicInput = z.object({
  projectId: z.string().uuid(),
  trackId: z.string().uuid().nullable(),
  beatSync: z.boolean(),
  volume: z.number().min(0).max(1.5),
});

// The project's music. Reels that follow the project are marked to be made
// again; reels with their own music choice are left alone.
export async function saveProjectMusic(input: z.input<typeof ProjectMusicInput>): Promise<Result> {
  await staff();
  const parsed = ProjectMusicInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the music settings" };
  const { projectId, trackId, beatSync, volume } = parsed.data;
  const supabase = await createClient();
  const { data: p } = await supabase
    .from("video_projects")
    .select("id, client_id, music_track_id, beat_sync, music_volume")
    .eq("id", projectId)
    .maybeSingle();
  if (!p) return { ok: false, error: "Project not found" };
  if (trackId && !(await trackAllowed(trackId, Number(p.client_id)))) {
    return { ok: false, error: "That track isn't available for this client" };
  }
  const same =
    (p.music_track_id ?? null) === trackId && Boolean(p.beat_sync) === beatSync && Number(p.music_volume) === volume;
  if (same) return { ok: true };
  const { error } = await supabase
    .from("video_projects")
    .update({ music_track_id: trackId, beat_sync: beatSync, music_volume: volume })
    .eq("id", projectId);
  if (error) return { ok: false, error: error.message };

  const { data: reels } = await supabase
    .from("video_reels")
    .select("id, settings, rendered_version, status")
    .eq("project_id", projectId);
  for (const r of reels ?? []) {
    const own = ((r.settings ?? {}) as { music?: { track_id?: unknown } }).music;
    const follows = !own || !("track_id" in own);
    // Only reels that were made (or are being planned) need remaking.
    if (follows && r.rendered_version != null && r.status !== "queued" && r.status !== "rendering") {
      await reelChanged(r.id as string, projectId);
    }
  }
  await logFeedback({ project_id: projectId, action: "music_changed", detail: { track_id: trackId, beat_sync: beatSync } });
  revalidatePath(`/video/projects/${projectId}`);
  return { ok: true };
}

const ReelMusicInput = z.object({
  reelId: z.string().uuid(),
  mode: z.enum(["project", "none", "track"]),
  trackId: z.string().uuid().nullable(),
  beatSync: z.boolean().nullable(), // null = as project
});

export async function saveReelMusic(input: z.input<typeof ReelMusicInput>): Promise<Result> {
  await staff();
  const parsed = ReelMusicInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the music settings" };
  const { reelId, mode, trackId, beatSync } = parsed.data;
  const supabase = await createClient();
  const { data: reel } = await supabase
    .from("video_reels")
    .select("id, project_id, status, settings, video_projects!inner(client_id)")
    .eq("id", reelId)
    .maybeSingle();
  if (!reel) return { ok: false, error: "Reel not found" };
  if (reel.status === "queued" || reel.status === "rendering") {
    return { ok: false, error: "Wait for this reel to finish being made, then change the music." };
  }
  const clientId = Number((reel.video_projects as unknown as { client_id: number }).client_id);
  if (mode === "track" && (!trackId || !(await trackAllowed(trackId, clientId)))) {
    return { ok: false, error: "That track isn't available for this client" };
  }
  const before = (reel.settings ?? {}) as Record<string, unknown>;
  const music: Record<string, unknown> = {};
  if (mode === "none") music.track_id = null;
  if (mode === "track") music.track_id = trackId;
  if (beatSync != null) music.beat_sync = beatSync;
  if (JSON.stringify(before.music ?? {}) === JSON.stringify(music)) return { ok: true };
  const settings = { ...before, music };
  if (Object.keys(music).length === 0) delete (settings as Record<string, unknown>).music;
  const { error } = await supabase.from("video_reels").update({ settings }).eq("id", reelId);
  if (error) return { ok: false, error: error.message };
  await logFeedback({ project_id: reel.project_id, reel_id: reelId, action: "music_changed", detail: music });
  await reelChanged(reelId, reel.project_id);
  return { ok: true };
}

// ── Captions ───────────────────────────────────────────────────────────────

const ProjectCaptionsInput = z.object({
  projectId: z.string().uuid(),
  enabled: z.boolean(),
  style: z.enum(CAPTION_STYLES),
});

// Project-wide captions. Made reels that follow the project are marked to be
// made again.
export async function saveProjectCaptions(input: z.input<typeof ProjectCaptionsInput>): Promise<Result> {
  await staff();
  const parsed = ProjectCaptionsInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the captions settings" };
  const { projectId, enabled, style } = parsed.data;
  const supabase = await createClient();
  const { data: p } = await supabase
    .from("video_projects")
    .select("id, captions, caption_style")
    .eq("id", projectId)
    .maybeSingle();
  if (!p) return { ok: false, error: "Project not found" };
  if (Boolean(p.captions) === enabled && p.caption_style === style) return { ok: true };
  const { error } = await supabase
    .from("video_projects")
    .update({ captions: enabled, caption_style: style })
    .eq("id", projectId);
  if (error) return { ok: false, error: error.message };
  const { data: reels } = await supabase
    .from("video_reels")
    .select("id, settings, rendered_version, status")
    .eq("project_id", projectId);
  for (const r of reels ?? []) {
    const own = ((r.settings ?? {}) as { captions?: { enabled?: boolean; style?: string } }).captions ?? {};
    // Follows the project's on/off, or is on by itself but uses the project's style.
    const affected = own.enabled === undefined || (own.enabled === true && own.style === undefined);
    if (affected && r.rendered_version != null && r.status !== "queued" && r.status !== "rendering") {
      await reelChanged(r.id as string, projectId);
    }
  }
  revalidatePath(`/video/projects/${projectId}`);
  return { ok: true };
}

const ReelCaptionsInput = z.object({
  reelId: z.string().uuid(),
  enabled: z.boolean().nullable(), // null = as project
  style: z.enum(CAPTION_STYLES).nullable(),
});

export async function saveReelCaptions(input: z.input<typeof ReelCaptionsInput>): Promise<Result> {
  await staff();
  const parsed = ReelCaptionsInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the captions settings" };
  const { reelId, enabled, style } = parsed.data;
  const supabase = await createClient();
  const { data: reel } = await supabase
    .from("video_reels")
    .select("id, project_id, status, settings")
    .eq("id", reelId)
    .maybeSingle();
  if (!reel) return { ok: false, error: "Reel not found" };
  if (reel.status === "queued" || reel.status === "rendering") {
    return { ok: false, error: "Wait for this reel to finish being made, then change the captions." };
  }
  const before = (reel.settings ?? {}) as Record<string, unknown>;
  const captions: Record<string, unknown> = {};
  if (enabled !== null) captions.enabled = enabled;
  if (style !== null) captions.style = style;
  if (JSON.stringify(before.captions ?? {}) === JSON.stringify(captions)) return { ok: true };
  const settings: Record<string, unknown> = { ...before, captions };
  if (Object.keys(captions).length === 0) delete settings.captions;
  const { error } = await supabase.from("video_reels").update({ settings }).eq("id", reelId);
  if (error) return { ok: false, error: error.message };
  await reelChanged(reelId, reel.project_id);
  return { ok: true };
}

const StyleObj = z.record(z.string(), z.unknown());
const TextStylesInput = z.object({
  reelId: z.string().uuid(),
  text: StyleObj, // the whole reel's story text ({} = defaults)
  caption: StyleObj, // the spoken captions ({} = defaults)
  shots: z.array(z.object({ decisionId: z.string().uuid(), style: StyleObj.nullable() })).max(100),
  remake: z.boolean().default(false),
});

const sameStyle = (a: unknown, b: unknown) => {
  const norm = (v: unknown) => JSON.stringify(Object.entries(cleanStyle(v)).sort(([x], [y]) => x.localeCompare(y)));
  return norm(a) === norm(b);
};

// How the reel's text looks: the story text for the whole reel, any shot's
// own override, and the spoken captions (each separate). Only valid values
// are kept (cleanStyle, same rules as the worker).
export async function saveTextStyles(input: z.input<typeof TextStylesInput>): Promise<Result> {
  await staff();
  const parsed = TextStylesInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the text style" };
  const { reelId, text, caption, shots, remake } = parsed.data;
  const supabase = await createClient();
  const { data: reel } = await supabase
    .from("video_reels")
    .select("id, project_id, status, settings")
    .eq("id", reelId)
    .maybeSingle();
  if (!reel) return { ok: false, error: "Reel not found" };
  if (reel.status === "queued" || reel.status === "rendering") {
    return { ok: false, error: "Wait for this reel to finish being made, then change the text style." };
  }
  const { data: rows, error: rowsError } = await supabase
    .from("video_edit_decisions")
    .select("id, text_overlay")
    .eq("reel_id", reelId);
  if (rowsError) return { ok: false, error: rowsError.message };
  const byId = new Map((rows ?? []).map((r) => [r.id, r]));
  if (!shots.every((s) => byId.has(s.decisionId))) {
    return { ok: false, error: "The shots changed while you were editing. Refresh the page and try again." };
  }

  let changed = false;
  for (const s of shots) {
    const overlay = { ...((byId.get(s.decisionId)?.text_overlay ?? {}) as Record<string, unknown>) };
    const next = cleanStyle(s.style);
    if (sameStyle(overlay.style, next)) continue;
    if (Object.keys(next).length) overlay.style = next;
    else delete overlay.style;
    const { error } = await supabase.from("video_edit_decisions").update({ text_overlay: overlay }).eq("id", s.decisionId);
    if (error) return { ok: false, error: error.message };
    changed = true;
  }

  const before = (reel.settings ?? {}) as Record<string, unknown>;
  const nextText = cleanStyle(text);
  const nextCaption = cleanStyle(caption);
  if (!sameStyle(before.text_style, nextText) || !sameStyle(before.caption_text, nextCaption)) {
    const settings: Record<string, unknown> = { ...before, text_style: nextText, caption_text: nextCaption };
    if (!Object.keys(nextText).length) delete settings.text_style;
    if (!Object.keys(nextCaption).length) delete settings.caption_text;
    const { error } = await supabase.from("video_reels").update({ settings }).eq("id", reelId);
    if (error) return { ok: false, error: error.message };
    changed = true;
  }

  if (changed) {
    await logFeedback({ project_id: reel.project_id, reel_id: reelId, action: "text_styled", detail: { text: nextText, caption: nextCaption } });
    await reelChanged(reelId, reel.project_id);
  }
  if (remake) return remakeReel(reelId);
  return { ok: true };
}

type TWord = { w: string; s: number; e: number; p?: number };

// Same rule as the worker's apply_correction: swap the words in that stretch
// of the file for the corrected text, spread over the same time.
function applyCorrection(words: TWord[], srcStart: number, srcEnd: number, text: string): TWord[] {
  const mid = (w: TWord) => (Number(w.s) + Number(w.e)) / 2;
  const inside = words.filter((w) => mid(w) >= srcStart - 1e-3 && mid(w) <= srcEnd + 1e-3);
  if (inside.length === 0) return words;
  const s0 = Number(inside[0].s);
  const e0 = Number(inside[inside.length - 1].e);
  const keep = words.filter((w) => !inside.includes(w));
  const parts = text.split(/\s+/).filter(Boolean);
  const step = (e0 - s0) / Math.max(1, parts.length);
  const added = parts.map((t, i) => ({
    w: t,
    s: Math.round((s0 + i * step) * 1000) / 1000,
    e: Math.round((s0 + (i + 1) * step) * 1000) / 1000,
    p: 1,
  }));
  return [...keep, ...added].sort((a, b) => Number(a.s) - Number(b.s));
}

const CaptionFixInput = z.object({
  reelId: z.string().uuid(),
  edits: z
    .array(z.object({ index: z.number().int().min(0), text: z.string().trim().max(200) }))
    .min(1)
    .max(200),
});

// Corrections are saved on the footage file's transcript, so they survive
// trims and fix the same words in every reel that uses them.
export async function fixCaptions(input: z.input<typeof CaptionFixInput>): Promise<Result> {
  await staff();
  const parsed = CaptionFixInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the captions" };
  const { reelId, edits } = parsed.data;
  const supabase = await createClient();
  const { data: reel } = await supabase
    .from("video_reels")
    .select("id, project_id, status, settings")
    .eq("id", reelId)
    .maybeSingle();
  if (!reel) return { ok: false, error: "Reel not found" };
  if (reel.status === "queued" || reel.status === "rendering") {
    return { ok: false, error: "Wait for this reel to finish being made, then fix the captions." };
  }
  const lines = (((reel.settings ?? {}) as { caption_lines?: unknown }).caption_lines ?? []) as {
    text: string;
    asset_id: string | null;
    src_start: number;
    src_end: number;
  }[];
  const byAsset = new Map<string, { srcStart: number; srcEnd: number; text: string }[]>();
  for (const e of edits) {
    const ln = lines[e.index];
    if (!ln || !ln.asset_id || ln.text === e.text) continue;
    const list = byAsset.get(ln.asset_id) ?? [];
    list.push({ srcStart: Number(ln.src_start), srcEnd: Number(ln.src_end), text: e.text });
    byAsset.set(ln.asset_id, list);
  }
  if (byAsset.size === 0) return { ok: true };

  const { data: assets } = await supabase
    .from("video_assets")
    .select("id, project_id, transcript")
    .in("id", [...byAsset.keys()])
    .eq("project_id", reel.project_id);
  for (const a of assets ?? []) {
    const t = (a.transcript ?? {}) as { words?: TWord[] } & Record<string, unknown>;
    let words = t.words ?? [];
    for (const fix of byAsset.get(a.id as string) ?? []) words = applyCorrection(words, fix.srcStart, fix.srcEnd, fix.text);
    const { error } = await supabase
      .from("video_assets")
      .update({ transcript: { ...t, words, edited_at: new Date().toISOString() } })
      .eq("id", a.id);
    if (error) return { ok: false, error: error.message };
  }
  await logFeedback({ project_id: reel.project_id, reel_id: reelId, action: "captions_fixed", detail: { count: edits.length } });
  await reelChanged(reelId, reel.project_id);
  return { ok: true };
}

// ── Branding ───────────────────────────────────────────────────────────────

const Hex = z
  .string()
  .trim()
  .regex(/^#[0-9A-Fa-f]{6}$/, "Colours look like #1A2B3C")
  .transform((v) => v.toUpperCase());

const BrandKitInput = z.object({
  clientId: z.number().int().positive(),
  watermark: z.boolean(),
  logoPosition: z.enum(LOGO_POSITIONS),
  logoScale: z.number().min(0.08).max(0.35),
  logoOpacity: z.number().min(0.2).max(1),
  primaryColor: Hex.nullable(),
  accentColor: Hex.nullable(),
  font: z.enum(BRAND_FONTS),
  endCard: z.boolean(),
  endCardText: z.string().trim().max(120, "Keep the end card line under 120 characters"),
  endCardS: z.number().min(1).max(5),
  endCardBg: Hex,
});

// Saved kits apply to reels made from now on (existing reels change when
// they're next made, so a kit tweak doesn't re-render a whole client).
export async function saveBrandKit(input: z.input<typeof BrandKitInput>): Promise<Result> {
  await staff();
  const parsed = BrandKitInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: parsed.error.issues[0]?.message ?? "Check the brand kit" };
  const k = parsed.data;
  const supabase = await createClient();
  const { data: c } = await supabase.from("clients").select("id").eq("id", k.clientId).maybeSingle();
  if (!c) return { ok: false, error: "Client not found" };
  const { error } = await supabase.from("video_brand_kits").upsert({
    client_id: k.clientId,
    watermark: k.watermark,
    logo_position: k.logoPosition,
    logo_scale: Math.round(k.logoScale * 100) / 100,
    logo_opacity: Math.round(k.logoOpacity * 100) / 100,
    primary_color: k.primaryColor,
    accent_color: k.accentColor,
    font: k.font,
    end_card: k.endCard,
    end_card_text: k.endCardText,
    end_card_s: Math.round(k.endCardS * 10) / 10,
    end_card_bg: k.endCardBg,
  });
  if (error) return { ok: false, error: error.message };
  revalidatePath(`/video/clients/${k.clientId}`);
  return { ok: true };
}

const LogoInput = z.object({
  clientId: z.number().int().positive(),
  storagePath: z.string().min(3).max(300),
});

// Called after the browser uploads the logo to the private brand bucket.
export async function setBrandLogo(input: z.input<typeof LogoInput>): Promise<Result> {
  await staff();
  const parsed = LogoInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Upload the logo again" };
  const { clientId, storagePath } = parsed.data;
  if (!storagePath.startsWith(`${clientId}/`) || !/\.(png|jpe?g|webp)$/i.test(storagePath) || storagePath.includes("..")) {
    return { ok: false, error: "Upload path doesn't match" };
  }
  const supabase = await createClient();
  const { data: c } = await supabase.from("clients").select("id").eq("id", clientId).maybeSingle();
  if (!c) return { ok: false, error: "Client not found" };
  const { data: before } = await supabase
    .from("video_brand_kits")
    .select("logo_path")
    .eq("client_id", clientId)
    .maybeSingle();
  const { error } = before
    ? await supabase.from("video_brand_kits").update({ logo_path: storagePath }).eq("client_id", clientId)
    : await supabase.from("video_brand_kits").insert({ client_id: clientId, logo_path: storagePath });
  if (error) return { ok: false, error: error.message };
  if (before?.logo_path && before.logo_path !== storagePath) {
    await supabase.storage.from(BRAND_BUCKET).remove([before.logo_path as string]);
  }
  revalidatePath(`/video/clients/${clientId}`);
  return { ok: true };
}

export async function removeBrandLogo(clientId: number): Promise<Result> {
  await staff();
  if (!Number.isInteger(clientId) || clientId <= 0) return { ok: false, error: "Client not found" };
  const supabase = await createClient();
  const { data: kit } = await supabase
    .from("video_brand_kits")
    .select("logo_path")
    .eq("client_id", clientId)
    .maybeSingle();
  if (!kit?.logo_path) return { ok: true };
  const { error } = await supabase.from("video_brand_kits").update({ logo_path: null }).eq("client_id", clientId);
  if (error) return { ok: false, error: error.message };
  await supabase.storage.from(BRAND_BUCKET).remove([kit.logo_path as string]);
  revalidatePath(`/video/clients/${clientId}`);
  return { ok: true };
}

const ProjectBrandingInput = z.object({
  projectId: z.string().uuid(),
  enabled: z.boolean(),
});

export async function saveProjectBranding(input: z.input<typeof ProjectBrandingInput>): Promise<Result> {
  await staff();
  const parsed = ProjectBrandingInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the branding setting" };
  const { projectId, enabled } = parsed.data;
  const supabase = await createClient();
  const { data: p } = await supabase.from("video_projects").select("id, branding").eq("id", projectId).maybeSingle();
  if (!p) return { ok: false, error: "Project not found" };
  if (Boolean(p.branding) === enabled) return { ok: true };
  const { error } = await supabase.from("video_projects").update({ branding: enabled }).eq("id", projectId);
  if (error) return { ok: false, error: error.message };
  const { data: reels } = await supabase
    .from("video_reels")
    .select("id, settings, rendered_version, status")
    .eq("project_id", projectId);
  for (const r of reels ?? []) {
    const own = ((r.settings ?? {}) as { branding?: { enabled?: boolean } }).branding ?? {};
    if (own.enabled === undefined && r.rendered_version != null && r.status !== "queued" && r.status !== "rendering") {
      await reelChanged(r.id as string, projectId);
    }
  }
  revalidatePath(`/video/projects/${projectId}`);
  return { ok: true };
}

const ReelBrandingInput = z.object({
  reelId: z.string().uuid(),
  enabled: z.boolean().nullable(), // null = as project
});

export async function saveReelBranding(input: z.input<typeof ReelBrandingInput>): Promise<Result> {
  await staff();
  const parsed = ReelBrandingInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "Check the branding setting" };
  const { reelId, enabled } = parsed.data;
  const supabase = await createClient();
  const { data: reel } = await supabase
    .from("video_reels")
    .select("id, project_id, status, settings")
    .eq("id", reelId)
    .maybeSingle();
  if (!reel) return { ok: false, error: "Reel not found" };
  if (reel.status === "queued" || reel.status === "rendering") {
    return { ok: false, error: "Wait for this reel to finish being made, then change the branding." };
  }
  const before = (reel.settings ?? {}) as Record<string, unknown>;
  const current = (before.branding as { enabled?: boolean } | undefined)?.enabled ?? null;
  if (current === enabled) return { ok: true };
  const settings: Record<string, unknown> = { ...before };
  if (enabled === null) delete settings.branding;
  else settings.branding = { enabled };
  const { error } = await supabase.from("video_reels").update({ settings }).eq("id", reelId);
  if (error) return { ok: false, error: error.message };
  await reelChanged(reelId, reel.project_id);
  return { ok: true };
}
