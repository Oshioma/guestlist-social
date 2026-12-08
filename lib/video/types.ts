// Shared types + constants for the AI video editor (/video).

export const ASPECTS = ["9:16", "1:1", "16:9"] as const;
export type Aspect = (typeof ASPECTS)[number];

export const OBJECTIVES = [
  "Brand awareness",
  "Product promotion",
  "Engagement",
  "Education",
  "Behind the scenes",
  "Lifestyle content",
  "Event promotion",
  "New product launch",
] as const;

export const TONES = [
  "Premium",
  "Fun & energetic",
  "Natural & authentic",
  "Relaxed lifestyle",
  "Educational",
  "Bold",
] as const;

// Upload validation — mirrored by the bucket's allowed_mime_types and size limit.
export const VIDEO_EXTENSIONS = ["mp4", "mov", "webm", "m4v"] as const;
export const VIDEO_MIME_BY_EXT: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/x-m4v",
  mov: "video/quicktime",
  webm: "video/webm",
};
export const VIDEO_MAX_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB

export const ORIGINALS_BUCKET = "video-originals";
export const DERIVED_BUCKET = "video-derived";

// How long before deletion the "back up your originals" prompt appears.
export const RETENTION_WARNING_DAYS = 14;
export const RETENTION_DAYS = 90;

export type ProjectStatus =
  | "draft"
  | "analysing"
  | "planning"
  | "plan_ready"
  | "generating"
  | "ready"
  | "failed"
  | "archived";

export type AssetStatus = "uploaded" | "processing" | "ready" | "failed";

export type VideoProject = {
  id: string;
  client_id: number;
  name: string;
  objective: string | null;
  brief: string;
  must_have: string;
  avoid: string;
  key_messages: string;
  audience: string;
  call_to_action: string;
  extra_notes: string;
  reel_count: number | null;
  reel_duration_s: number | null;
  aspect_ratio: Aspect;
  style_preset_id: string | null;
  allow_reuse: boolean;
  approve_plan_first: boolean;
  status: ProjectStatus;
  status_message: string | null;
  created_at: string;
  updated_at: string;
};

export type VideoAsset = {
  id: string;
  client_id: number;
  project_id: string | null;
  storage_path: string;
  original_filename: string;
  size_bytes: number;
  status: AssetStatus;
  error: string | null;
  duration_s: number | null;
  width: number | null;
  height: number | null;
  fps: number | null;
  video_codec: string | null;
  has_audio: boolean | null;
  proxy_path: string | null;
  thumbnail_path: string | null;
  retain_until: string;
  original_deleted_at: string | null;
  created_at: string;
};

export type StylePreset = {
  id: string;
  name: string;
  description: string;
  pace: "slow" | "medium" | "fast";
  avg_shot_s: number;
  example_url: string | null;
  is_trend: boolean;
  active: boolean;
  sort_order: number;
};

export type ClientVideoSettings = {
  client_id: number;
  tone: string[];
  editing_notes: string;
  avoid_notes: string;
  default_aspect: Aspect;
  default_duration_s: number | null;
  keep_natural_audio: boolean;
  learned: Record<string, unknown>;
};

export const PROJECT_STATUS_LABEL: Record<ProjectStatus, string> = {
  draft: "Waiting for footage",
  analysing: "Analysing footage",
  planning: "Planning reels",
  plan_ready: "Plan ready to approve",
  generating: "Making reels",
  ready: "Reels ready",
  failed: "Needs attention",
  archived: "Archived",
};

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds == null || !Number.isFinite(Number(seconds))) return "—";
  const s = Math.round(Number(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  return `${m}:${String(sec).padStart(2, "0")}`;
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}
