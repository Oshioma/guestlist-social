import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { DERIVED_BUCKET } from "./types";

// Upload links (no sign-in). The token is the only authority: these helpers
// use the service role, so every query is keyed by the token and returns only
// that link's / that upload's own data — never a list across clients.

export type ActiveLink = { id: string; client_id: number; label: string; daily_limit: number; client_name: string };

export async function findActiveLink(token: string): Promise<ActiveLink | null> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(token)) return null;
  const admin = createAdminClient();
  const { data } = await admin
    .from("video_upload_links")
    .select("id, client_id, label, daily_limit, active")
    .eq("token", token)
    .maybeSingle();
  if (!data || !data.active) return null;
  const { data: client } = await admin.from("clients").select("name").eq("id", data.client_id).maybeSingle();
  return {
    id: data.id as string,
    client_id: Number(data.client_id),
    label: (data.label as string) ?? "",
    daily_limit: Number(data.daily_limit) || 20,
    client_name: (client?.name as string | null) ?? "",
  };
}

export type UploadResult = {
  name: string;
  client_name: string;
  stage: "receiving" | "planning" | "making" | "ready" | "problem";
  files: number;
  play_url: string | null;
  download_url: string | null;
  poster_url: string | null;
};

// What the uploader may see about their own upload: progress, and the made
// video once there is one. No plan details, notes or other reels.
export async function getUploadResult(resultToken: string): Promise<UploadResult | null> {
  if (!/^[A-Za-z0-9_-]{20,64}$/.test(resultToken)) return null;
  const admin = createAdminClient();
  const { data: project } = await admin
    .from("video_projects")
    .select("id, client_id, name, status")
    .eq("public_token", resultToken)
    .maybeSingle();
  if (!project) return null;
  const [{ data: client }, { data: assets }, { data: reels }] = await Promise.all([
    admin.from("clients").select("name").eq("id", project.client_id).maybeSingle(),
    admin.from("video_assets").select("status").eq("project_id", project.id),
    admin
      .from("video_reels")
      .select("status, render_path, thumbnail_path, position")
      .eq("project_id", project.id)
      .order("position"),
  ]);
  const files = (assets ?? []).length;
  const made = (reels ?? []).find((r) => r.render_path);
  const busy = (reels ?? []).some((r) => r.status === "queued" || r.status === "rendering");
  const processing = (assets ?? []).some((a) => a.status === "uploaded" || a.status === "processing");

  let stage: UploadResult["stage"] = "planning";
  if (made) stage = "ready";
  else if (busy) stage = "making";
  else if (files === 0 || processing) stage = "receiving";
  else if (project.status === "failed") stage = "problem";

  let play_url: string | null = null;
  let download_url: string | null = null;
  let poster_url: string | null = null;
  if (made) {
    const store = admin.storage.from(DERIVED_BUCKET);
    const safe = String(project.name).replace(/[^\w\- ]+/g, "").trim().slice(0, 60) || "video";
    const [play, dl, poster] = await Promise.all([
      store.createSignedUrl(made.render_path as string, 60 * 60),
      store.createSignedUrl(made.render_path as string, 60 * 60, { download: `${safe}.mp4` }),
      made.thumbnail_path ? store.createSignedUrl(made.thumbnail_path as string, 60 * 60) : Promise.resolve({ data: null }),
    ]);
    play_url = play.data?.signedUrl ?? null;
    download_url = dl.data?.signedUrl ?? null;
    poster_url = poster.data?.signedUrl ?? null;
  }
  return {
    name: project.name as string,
    client_name: (client?.name as string | null) ?? "",
    stage,
    files,
    play_url,
    download_url,
    poster_url,
  };
}
