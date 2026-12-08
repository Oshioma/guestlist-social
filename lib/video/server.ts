import "server-only";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { getMemberAccess, type MemberAccess } from "@/lib/auth/permissions";
import {
  DERIVED_BUCKET,
  ORIGINALS_BUCKET,
  RETENTION_WARNING_DAYS,
  type ClientVideoSettings,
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

export async function listStylePresets(includeInactive = false): Promise<StylePreset[]> {
  const supabase = await createClient();
  let q = supabase.from("video_style_presets").select("*").order("sort_order").order("name");
  if (!includeInactive) q = q.eq("active", true);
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
  return ((projects ?? []) as VideoProject[]).map((p) => ({
    ...p,
    client_name: names.get(p.client_id) ?? `Client ${p.client_id}`,
    asset_count: counts.get(p.id)?.n ?? 0,
    footage_s: counts.get(p.id)?.s ?? 0,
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
    .select("id, kind, asset_id, status, progress, message, error, attempts, max_attempts")
    .eq("project_id", projectId)
    .in("status", ["queued", "running"]);
  return (data ?? []) as JobRow[];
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
