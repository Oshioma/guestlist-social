import "server-only";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getMemberAccess, type MemberAccess } from "@/lib/auth/permissions";
import { cleanStyle } from "./textStyle";
import {
  BRAND_BUCKET,
  DERIVED_BUCKET,
  MUSIC_BUCKET,
  defaultBrandKit,
  type BrandKit,
  type BrandKitView,
  ORIGINALS_BUCKET,
  RETENTION_WARNING_DAYS,
  type ClientVideoSettings,
  type MusicTrack,
  type MusicTrackView,
  type SegmentView,
  type ReelView,
  type ShotView,
  BACKGROUND_MODES,
  type BackgroundMode,
  type ShotBackground,
  type StylePreset,
  type VideoAsset,
  type VideoProject,
} from "./types";

// The video editor is agency-staff only in v1. Every page and action goes
// through requireVideoStaff(); RLS (video_is_staff()) enforces the same rule
// in the database, so a missed check here still fails closed.
export async function requireVideoStaff(): Promise<MemberAccess> {
  const access = await getMemberAccess();
  if (!access) redirect("/sign-in?next=/video");
  return access;
}

export type ClientOption = { id: number; name: string };

export async function listClients(): Promise<ClientOption[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("clients")
    .select("id, name, archived")
    .order("name", { ascending: true });
  return ((data ?? []) as { id: number; name: string | null; archived: boolean | null }[])
    .filter((c) => !c.archived)
    .map((c) => ({ id: c.id, name: c.name ?? `Client ${c.id}` }));
}

export async function getClient(id: number): Promise<ClientOption | null> {
  const supabase = await createClient();
  const { data } = await supabase.from("clients").select("id, name").eq("id", id).maybeSingle();
  if (!data) return null;
  return { id: data.id as number, name: (data.name as string) ?? `Client ${id}` };
}

// Pickers get approved styles only; the Styles library also sees research
// drafts waiting for review (and rejected ones).
export async function listStylePresets(includeInactive = false, includeDrafts = false): Promise<StylePreset[]> {
  const supabase = await createClient();
  let q = supabase.from("video_style_presets").select("*").order("sort_order").order("name");
  if (!includeInactive) q = q.eq("active", true);
  if (!includeDrafts) q = q.eq("status", "approved");
  const { data } = await q;
  return (data ?? []) as StylePreset[];
}

export async function getClientVideoSettings(clientId: number): Promise<ClientVideoSettings> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("video_client_settings")
    .select("*")
    .eq("client_id", clientId)
    .maybeSingle();
  return (
    (data as ClientVideoSettings | null) ?? {
      client_id: clientId,
      tone: [],
      editing_notes: "",
      avoid_notes: "",
      default_aspect: "9:16",
      default_duration_s: null,
      keep_natural_audio: true,
      learned: {},
    }
  );
}

// The client's brand kit (defaults when none saved yet), with a short-lived
// link to show the logo. Session client: RLS keeps it staff-only.
export async function getBrandKit(clientId: number): Promise<BrandKitView> {
  const supabase = await createClient();
  const { data } = await supabase.from("video_brand_kits").select("*").eq("client_id", clientId).maybeSingle();
  const kit = (data as BrandKit | null) ?? defaultBrandKit(clientId);
  let logoUrl: string | null = null;
  if (kit.logo_path) {
    const { data: signed } = await supabase.storage.from(BRAND_BUCKET).createSignedUrl(kit.logo_path, 60 * 60);
    logoUrl = signed?.signedUrl ?? null;
  }
  return {
    ...kit,
    logo_scale: Number(kit.logo_scale),
    logo_opacity: Number(kit.logo_opacity),
    end_card_s: Number(kit.end_card_s),
    exists: Boolean(data),
    logo_url: logoUrl,
  };
}

export async function listContentPillars(clientId: number): Promise<string[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("content_pillars")
    .select("name, archived")
    .eq("client_id", clientId)
    .order("sort_order");
  return ((data ?? []) as { name: string; archived: boolean }[])
    .filter((p) => !p.archived)
    .map((p) => p.name);
}

export type ProjectListRow = VideoProject & {
  client_name: string;
  asset_count: number;
  footage_s: number;
  // Single videos open straight onto their video once it has been made.
  made_reel_id: string | null;
};

export async function listProjects(): Promise<ProjectListRow[]> {
  const supabase = await createClient();
  const [{ data: projects }, clients, { data: assets }] = await Promise.all([
    supabase
      .from("video_projects")
      .select("*")
      .neq("status", "archived")
      .order("updated_at", { ascending: false })
      .limit(100),
    listClients(),
    supabase.from("video_assets").select("project_id, duration_s"),
  ]);
  const names = new Map(clients.map((c) => [c.id, c.name]));
  const counts = new Map<string, { n: number; s: number }>();
  for (const a of (assets ?? []) as { project_id: string | null; duration_s: number | null }[]) {
    if (!a.project_id) continue;
    const c = counts.get(a.project_id) ?? { n: 0, s: 0 };
    c.n += 1;
    c.s += Number(a.duration_s ?? 0);
    counts.set(a.project_id, c);
  }
  const singles = ((projects ?? []) as VideoProject[]).filter((p) => p.kind === "single").map((p) => p.id);
  const made = new Map<string, string>();
  if (singles.length) {
    const { data: reels } = await supabase
      .from("video_reels")
      .select("id, project_id, position")
      .in("project_id", singles)
      .not("render_path", "is", null)
      .order("position");
    for (const r of (reels ?? []) as { id: string; project_id: string }[]) {
      if (!made.has(r.project_id)) made.set(r.project_id, r.id);
    }
  }
  return ((projects ?? []) as VideoProject[]).map((p) => ({
    ...p,
    client_name: names.get(p.client_id) ?? `Client ${p.client_id}`,
    asset_count: counts.get(p.id)?.n ?? 0,
    footage_s: counts.get(p.id)?.s ?? 0,
    made_reel_id: made.get(p.id) ?? null,
  }));
}

export async function getProject(id: string): Promise<VideoProject | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const supabase = await createClient();
  const { data } = await supabase.from("video_projects").select("*").eq("id", id).maybeSingle();
  return (data as VideoProject | null) ?? null;
}

export type AssetWithUrls = VideoAsset & {
  thumbnail_url: string | null;
  preview_url: string | null;
};

// Signed, time-limited URLs only — the buckets are private.
async function withUrls(assets: VideoAsset[]): Promise<AssetWithUrls[]> {
  const supabase = await createClient();
  const derivedPaths = assets.flatMap((a) =>
    [a.thumbnail_path, a.proxy_path].filter((p): p is string => Boolean(p))
  );
  const urlByPath = new Map<string, string>();
  if (derivedPaths.length > 0) {
    const { data: signed } = await supabase.storage
      .from(DERIVED_BUCKET)
      .createSignedUrls(derivedPaths, 60 * 60);
    for (const s of signed ?? []) {
      if (s.path && s.signedUrl) urlByPath.set(s.path, s.signedUrl);
    }
  }
  return assets.map((a) => ({
    ...a,
    thumbnail_url: a.thumbnail_path ? urlByPath.get(a.thumbnail_path) ?? null : null,
    preview_url: a.proxy_path ? urlByPath.get(a.proxy_path) ?? null : null,
  }));
}

export async function listProjectAssets(projectId: string): Promise<AssetWithUrls[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("video_assets")
    .select("*")
    .eq("project_id", projectId)
    .order("created_at", { ascending: true });
  return withUrls((data ?? []) as VideoAsset[]);
}

// A client's footage library: everything uploaded for them, newest first.
export async function listClientAssets(clientId: number, limit = 200): Promise<AssetWithUrls[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("video_assets")
    .select("*")
    .eq("client_id", clientId)
    .order("created_at", { ascending: false })
    .limit(limit);
  return withUrls((data ?? []) as VideoAsset[]);
}

export type JobRow = {
  id: string;
  kind: string;
  asset_id: string | null;
  reel_id?: string | null;
  status: string;
  progress: number;
  message: string | null;
  error: string | null;
  attempts: number;
  max_attempts: number;
};

export async function listActiveJobs(projectId: string): Promise<JobRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("video_jobs")
    .select("id, kind, asset_id, reel_id, status, progress, message, error, attempts, max_attempts")
    .eq("project_id", projectId)
    .in("status", ["queued", "running"]);
  return (data ?? []) as JobRow[];
}

// The most recent job of each kind+file that failed and hasn't been followed
// by a success — shown so a failed analysis is never silent.
export async function listFailedJobs(projectId: string): Promise<JobRow[]> {
  const supabase = await createClient();
  const { data } = await supabase
    .from("video_jobs")
    .select("id, kind, asset_id, reel_id, status, progress, message, error, attempts, max_attempts, created_at")
    .eq("project_id", projectId)
    .in("kind", ["analyse", "match", "edit", "render"])
    .order("created_at", { ascending: false })
    .limit(100);
  const seen = new Set<string>();
  const failed: JobRow[] = [];
  for (const j of (data ?? []) as (JobRow & { created_at: string })[]) {
    const key = `${j.kind}:${j.asset_id ?? ""}:${j.reel_id ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (j.status === "failed") failed.push(j);
  }
  return failed;
}

type SegmentRow = {
  id: string;
  asset_id: string;
  start_s: number;
  end_s: number;
  description: string | null;
  shot_type: string | null;
  flags: string[] | null;
  fixable: string[] | null;
  usable: boolean | null;
  unusable_reason: string | null;
  score_technical: number | null;
  score_interest: number | null;
  thumbnail_path: string | null;
};

type MatchRow = {
  segment_id: string;
  score_relevance: number | null;
  score_brand: number | null;
  score_similarity: number | null;
  matched_must_have: string[] | null;
  category: string | null;
  rationale: string | null;
  avoid_hit: boolean | null;
};

// Every analysed moment in the project's footage, with its brief match.
export async function listProjectSegments(
  projectId: string,
  assets: AssetWithUrls[]
): Promise<SegmentView[]> {
  const ids = assets.filter((a) => a.analysed_at).map((a) => a.id);
  if (ids.length === 0) return [];
  const supabase = await createClient();

  const segRows: SegmentRow[] = [];
  for (let from = 0; ; from += 1000) {
    const { data } = await supabase
      .from("video_segments")
      .select(
        "id, asset_id, start_s, end_s, description, shot_type, flags, fixable, usable, unusable_reason, score_technical, score_interest, thumbnail_path"
      )
      .in("asset_id", ids)
      .order("asset_id")
      .order("start_s")
      .range(from, from + 999);
    segRows.push(...((data ?? []) as SegmentRow[]));
    if (!data || data.length < 1000) break;
  }

  const matchRows: MatchRow[] = [];
  for (let from = 0; ; from += 1000) {
    const { data } = await supabase
      .from("video_segment_matches")
      .select("segment_id, score_relevance, score_brand, score_similarity, matched_must_have, category, rationale, avoid_hit")
      .eq("project_id", projectId)
      .range(from, from + 999);
    matchRows.push(...((data ?? []) as MatchRow[]));
    if (!data || data.length < 1000) break;
  }
  const matchBy = new Map(matchRows.map((m) => [m.segment_id, m]));

  const thumbs = segRows.map((s) => s.thumbnail_path).filter((p): p is string => Boolean(p));
  const urlBy = new Map<string, string>();
  for (let i = 0; i < thumbs.length; i += 500) {
    const { data } = await supabase.storage.from(DERIVED_BUCKET).createSignedUrls(thumbs.slice(i, i + 500), 60 * 60);
    for (const s of data ?? []) if (s.path && s.signedUrl) urlBy.set(s.path, s.signedUrl);
  }
  const assetBy = new Map(assets.map((a) => [a.id, a]));

  return segRows.map((s) => {
    const m = matchBy.get(s.id);
    const a = assetBy.get(s.asset_id);
    return {
      id: s.id,
      asset_id: s.asset_id,
      filename: a?.original_filename ?? "",
      start_s: Number(s.start_s),
      end_s: Number(s.end_s),
      description: s.description,
      shot_type: s.shot_type,
      flags: s.flags ?? [],
      fixable: s.fixable ?? [],
      usable: Boolean(s.usable),
      unusable_reason: s.unusable_reason,
      score_technical: s.score_technical,
      score_interest: s.score_interest,
      thumbnail_url: s.thumbnail_path ? urlBy.get(s.thumbnail_path) ?? null : null,
      preview_url: a?.preview_url ?? null,
      rotation: a?.upright_turn ?? 0,
      match: m
        ? {
            relevance: Number(m.score_relevance ?? 0),
            brand: Number(m.score_brand ?? 0),
            similarity: Number(m.score_similarity ?? 0),
            must_have: m.matched_must_have ?? [],
            category: m.category,
            rationale: m.rationale,
            avoid_hit: Boolean(m.avoid_hit),
          }
        : null,
    };
  });
}

export type ExpiringAsset = {
  id: string;
  original_filename: string;
  size_bytes: number;
  retain_until: string;
  project_id: string | null;
  client_id: number;
};

// Originals that will be deleted within the warning window and haven't been yet.
export async function listExpiringOriginals(): Promise<ExpiringAsset[]> {
  const supabase = await createClient();
  const cutoff = new Date(Date.now() + RETENTION_WARNING_DAYS * 86400_000).toISOString();
  const { data } = await supabase
    .from("video_assets")
    .select("id, original_filename, size_bytes, retain_until, project_id, client_id")
    .is("original_deleted_at", null)
    .lte("retain_until", cutoff)
    .order("retain_until", { ascending: true })
    .limit(200);
  return (data ?? []) as ExpiringAsset[];
}

export async function signedOriginalDownloadUrl(path: string, filename: string): Promise<string | null> {
  const supabase = await createClient();
  const { data } = await supabase.storage
    .from(ORIGINALS_BUCKET)
    .createSignedUrl(path, 60 * 60, { download: filename });
  return data?.signedUrl ?? null;
}

// Everything the brief form needs to show each client's saved style without
// a round trip when the client is switched.
export async function loadFormContext() {
  const supabase = await createClient();
  const [clients, presets, { data: settings }, { data: pillars }] = await Promise.all([
    listClients(),
    listStylePresets(),
    supabase.from("video_client_settings").select("*"),
    supabase.from("content_pillars").select("client_id, name, archived, sort_order").order("sort_order"),
  ]);
  const settingsByClient: Record<number, ClientVideoSettings> = {};
  for (const s of (settings ?? []) as ClientVideoSettings[]) settingsByClient[s.client_id] = s;
  const pillarsByClient: Record<number, string[]> = {};
  for (const p of (pillars ?? []) as { client_id: number; name: string; archived: boolean }[]) {
    if (p.archived) continue;
    (pillarsByClient[p.client_id] ??= []).push(p.name);
  }
  return { clients, presets, settingsByClient, pillarsByClient };
}

// The reel plan: reels in order, each with its shots (edit decisions).
export async function listProjectReels(
  projectId: string,
  assets: AssetWithUrls[],
  segments: SegmentView[]
): Promise<ReelView[]> {
  const supabase = await createClient();
  const { data: reels } = await supabase
    .from("video_reels")
    .select(
      "id, position, title, theme, purpose, target_duration_s, duration_s, aspect_ratio, status, error, settings, version, rendered_version, rendered_at, render_path, thumbnail_path, captions_path"
    )
    .eq("project_id", projectId)
    .order("position");
  if (!reels || reels.length === 0) return [];

  // Made videos: a play link, a download link (with a friendly file name) and the cover.
  const play = new Map<string, string>();
  const download = new Map<string, string>();
  const covers = reels.map((r) => r.thumbnail_path).filter((p): p is string => Boolean(p));
  const renders = reels.filter((r) => r.render_path);
  if (renders.length) {
    const { data } = await supabase.storage.from(DERIVED_BUCKET).createSignedUrls(
      renders.map((r) => r.render_path as string),
      60 * 60
    );
    for (const s of data ?? []) if (s.path && s.signedUrl) play.set(s.path, s.signedUrl);
    await Promise.all(
      renders.map(async (r, i) => {
        const name = `${String(i + 1).padStart(2, "0")} ${r.title}`.replace(/[^\w\- ]+/g, "").trim() || "reel";
        const { data: d } = await supabase.storage
          .from(DERIVED_BUCKET)
          .createSignedUrl(r.render_path as string, 60 * 60, { download: `${name}.mp4` });
        if (d?.signedUrl) download.set(r.id, d.signedUrl);
      })
    );
  }
  if (covers.length) {
    const { data } = await supabase.storage.from(DERIVED_BUCKET).createSignedUrls(covers, 60 * 60);
    for (const s of data ?? []) if (s.path && s.signedUrl) play.set(s.path, s.signedUrl);
  }
  const srt = new Map<string, string>();
  await Promise.all(
    reels
      .filter((r) => r.captions_path)
      .map(async (r) => {
        const name = (r.title as string).replace(/[^\w\- ]+/g, "").trim() || "reel";
        const { data: d } = await supabase.storage
          .from(DERIVED_BUCKET)
          .createSignedUrl(r.captions_path as string, 60 * 60, { download: `${name}.srt` });
        if (d?.signedUrl) srt.set(r.id, d.signedUrl);
      })
  );
  const { data: decisions } = await supabase
    .from("video_edit_decisions")
    .select(
      "id, reel_id, position, segment_id, asset_id, src_start_s, src_end_s, enhance, text_overlay, locked, crop, audio, background"
    )
    .in(
      "reel_id",
      reels.map((r) => r.id)
    )
    .order("position");
  const segBy = new Map(segments.map((s) => [s.id, s]));
  const assetBy = new Map(assets.map((a) => [a.id, a]));
  const backgrounds = await signShotBackgrounds(supabase, decisions ?? []);
  const shotsBy = new Map<string, ShotView[]>();
  for (const d of decisions ?? []) {
    const seg = d.segment_id ? segBy.get(d.segment_id) : undefined;
    const asset = assetBy.get(d.asset_id);
    const list = shotsBy.get(d.reel_id) ?? [];
    list.push({
      id: d.id,
      position: d.position,
      segment_id: d.segment_id,
      asset_id: d.asset_id,
      filename: asset?.original_filename ?? "",
      src_start_s: Number(d.src_start_s),
      src_end_s: Number(d.src_end_s),
      role: (d.text_overlay as { role?: string } | null)?.role ?? null,
      text: (d.text_overlay as { text?: string } | null)?.text?.trim() || null,
      background: backgrounds.get(d.id) ?? null,
      style: (() => {
        const st = cleanStyle((d.text_overlay as { style?: unknown } | null)?.style);
        return Object.keys(st).length ? st : null;
      })(),
      beat: (d.text_overlay as { beat?: string } | null)?.beat?.trim() || null,
      enhance: (d.enhance ?? {}) as Record<string, boolean>,
      description: seg?.description ?? null,
      shot_type: seg?.shot_type ?? null,
      thumbnail_url: seg?.thumbnail_url ?? asset?.thumbnail_url ?? null,
      preview_url: asset?.preview_url ?? null,
      locked: Boolean(d.locked),
      crop: (d.crop ?? {}) as ShotView["crop"],
      audio: (d.audio ?? {}) as ShotView["audio"],
      asset_duration_s: asset?.duration_s != null ? Number(asset.duration_s) : null,
      // Sideways footage is framed and shown upright: swap the sides.
      src_w: (asset?.upright_turn ?? 0) % 180 ? asset?.height ?? null : asset?.width ?? null,
      src_h: (asset?.upright_turn ?? 0) % 180 ? asset?.width ?? null : asset?.height ?? null,
      rotation: asset?.upright_turn ?? 0,
      has_audio: Boolean(asset?.has_audio),
    });
    shotsBy.set(d.reel_id, list);
  }
  return reels.map((r) => {
    const shots = shotsBy.get(r.id) ?? [];
    return {
      id: r.id,
      position: r.position,
      title: r.title,
      theme: r.theme,
      purpose: r.purpose,
      target_duration_s: r.target_duration_s,
      duration_s: shots.reduce((t, s) => t + (s.src_end_s - s.src_start_s), 0),
      aspect_ratio: r.aspect_ratio,
      status: r.status,
      error: r.error,
      version: r.version,
      rendered_version: r.rendered_version,
      rendered_at: r.rendered_at,
      settings: (r.settings ?? {}) as ReelView["settings"],
      play_url: r.render_path ? play.get(r.render_path) ?? null : null,
      download_url: download.get(r.id) ?? null,
      poster_url: r.thumbnail_path ? play.get(r.thumbnail_path) ?? null : null,
      captions_url: srt.get(r.id) ?? null,
      shots,
    };
  });
}

// The "Download all" ZIP, if one has been built since the last reel was made.
export async function exportDownloadUrl(
  project: { export_path: string | null; export_at: string | null; name: string },
  reels: ReelView[]
): Promise<string | null> {
  if (!project.export_path || !project.export_at) return null;
  const made = reels.filter((r) => r.status === "ready");
  if (made.length === 0) return null;
  const newest = Math.max(...made.map((r) => (r.rendered_at ? Date.parse(r.rendered_at) : 0)));
  if (newest > Date.parse(project.export_at)) return null; // stale: a newer reel isn't in it
  const supabase = await createClient();
  const name = project.name.replace(/[^\w\- ]+/g, "").trim() || "reels";
  const { data } = await supabase.storage
    .from(DERIVED_BUCKET)
    .createSignedUrl(project.export_path, 60 * 60, { download: `${name}.zip` });
  return data?.signedUrl ?? null;
}

// Music library. With a client id: the house library plus that client's own
// tracks (what a project for that client may use). Without: everything.
export async function listMusicTracks(
  clientId?: number,
  opts: { includeInactive?: boolean; withUrls?: boolean } = {}
): Promise<MusicTrackView[]> {
  const supabase = await createClient();
  let q = supabase.from("video_music_tracks").select("*").order("created_at", { ascending: false });
  if (clientId !== undefined) q = q.or(`client_id.is.null,client_id.eq.${Number(clientId)}`);
  if (!opts.includeInactive) q = q.eq("active", true);
  const { data } = await q;
  const tracks = (data ?? []) as MusicTrack[];

  const clientIds = [...new Set(tracks.map((t) => t.client_id).filter((c): c is number => c != null))];
  const names = new Map<number, string>();
  if (clientIds.length) {
    const { data: cs } = await supabase.from("clients").select("id, name").in("id", clientIds);
    for (const c of cs ?? []) names.set(c.id as number, c.name as string);
  }
  const urls = new Map<string, string>();
  if (opts.withUrls && tracks.length) {
    const { data: signed } = await supabase.storage
      .from(MUSIC_BUCKET)
      .createSignedUrls(tracks.map((t) => t.storage_path), 60 * 60);
    for (const x of signed ?? []) if (x.path && x.signedUrl) urls.set(x.path, x.signedUrl);
  }
  return tracks.map((t) => ({
    ...t,
    play_url: urls.get(t.storage_path) ?? null,
    client_name: t.client_id != null ? names.get(t.client_id) ?? null : null,
  }));
}

export type UploadLinkRow = {
  id: string;
  token: string;
  client_id: number;
  client_name: string;
  label: string;
  active: boolean;
  daily_limit: number;
  created_at: string;
  uploads: number;
  uploads_today: number;
};

// Staff list of upload links (RLS: staff only), with how much each is used.
export async function listUploadLinks(): Promise<UploadLinkRow[]> {
  const supabase = await createClient();
  const [{ data: links }, clients, { data: projects }] = await Promise.all([
    supabase
      .from("video_upload_links")
      .select("id, token, client_id, label, active, daily_limit, created_at")
      .order("created_at", { ascending: false }),
    listClients(),
    supabase.from("video_projects").select("upload_link_id, created_at").not("upload_link_id", "is", null),
  ]);
  const names = new Map(clients.map((c) => [c.id, c.name]));
  const since = Date.now() - 24 * 60 * 60 * 1000;
  const used = new Map<string, { n: number; today: number }>();
  for (const p of (projects ?? []) as { upload_link_id: string; created_at: string }[]) {
    const u = used.get(p.upload_link_id) ?? { n: 0, today: 0 };
    u.n += 1;
    if (new Date(p.created_at).getTime() >= since) u.today += 1;
    used.set(p.upload_link_id, u);
  }
  // Only links for clients this person can see.
  return ((links ?? []) as Omit<UploadLinkRow, "client_name" | "uploads" | "uploads_today">[])
    .filter((l) => names.has(Number(l.client_id)))
    .map((l) => ({
      ...l,
      client_id: Number(l.client_id),
      client_name: names.get(Number(l.client_id)) ?? "",
      uploads: used.get(l.id)?.n ?? 0,
      uploads_today: used.get(l.id)?.today ?? 0,
    }));
}

type BgRow = {
  mode?: string;
  colour?: string;
  image_path?: string;
  keep_below?: number;
  matte?: { status?: string; error?: string | null; preview_path?: string; for?: Record<string, unknown> };
};

// Shots with a removed/replaced background: their settings plus short-lived
// links to the preview still and the chosen picture.
async function signShotBackgrounds(
  supabase: Awaited<ReturnType<typeof createClient>>,
  decisions: { id: string; background?: unknown }[]
): Promise<Map<string, ShotBackground>> {
  const out = new Map<string, ShotBackground>();
  const rows = decisions
    .map((d) => ({ id: d.id, bg: (d.background ?? {}) as BgRow }))
    .filter((r) => (BACKGROUND_MODES as readonly string[]).includes(String(r.bg.mode)));
  if (rows.length === 0) return out;
  const previews = rows.map((r) => r.bg.matte?.preview_path).filter(Boolean) as string[];
  const images = rows.map((r) => r.bg.image_path).filter(Boolean) as string[];
  const [prev, img] = await Promise.all([
    previews.length
      ? supabase.storage.from(DERIVED_BUCKET).createSignedUrls(previews, 60 * 60)
      : Promise.resolve({ data: [] as { path: string | null; signedUrl: string }[] }),
    images.length
      ? supabase.storage.from(BRAND_BUCKET).createSignedUrls(images, 60 * 60)
      : Promise.resolve({ data: [] as { path: string | null; signedUrl: string }[] }),
  ]);
  const url = (list: { path: string | null; signedUrl: string }[] | null, p?: string) =>
    (p && list?.find((x) => x.path === p)?.signedUrl) || null;
  for (const { id, bg } of rows) {
    const shown = (bg.matte?.for ?? null) as BgRow | null;
    const current =
      Boolean(shown) &&
      shown!.mode === bg.mode &&
      (bg.mode !== "colour" || String(shown!.colour ?? "").toUpperCase() === String(bg.colour ?? "").toUpperCase()) &&
      (bg.mode !== "image" || shown!.image_path === bg.image_path) &&
      Number(shown!.keep_below ?? 0) === Number(bg.keep_below ?? 0);
    out.set(id, {
      mode: bg.mode as BackgroundMode,
      colour: bg.colour,
      image_path: bg.image_path,
      image_url: url(img.data, bg.image_path),
      keep_below: typeof bg.keep_below === "number" ? bg.keep_below : null,
      status: (bg.matte?.status as ShotBackground["status"]) ?? null,
      error: bg.matte?.error ?? null,
      preview_url: url(prev.data, bg.matte?.preview_path),
      preview_current: current,
    });
  }
  return out;
}
