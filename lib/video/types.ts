// Shared types + constants for the AI video editor (/video).

import type { TypeStyle } from "./textStyle";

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
// Upload links (no sign-in): per upload, and how many uploads a link takes a day.
export const PUBLIC_MAX_FILES = 20;
export const PUBLIC_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB in total
export const PUBLIC_DAILY_LIMIT = 20;

export const ORIGINALS_BUCKET = "video-originals";
export const DERIVED_BUCKET = "video-derived";
export const MUSIC_BUCKET = "video-music";
export const MUSIC_EXTENSIONS = ["mp3", "wav", "m4a", "aac", "flac", "ogg"] as const;
export const MUSIC_MAX_BYTES = 200 * 1024 * 1024; // 200 MB

export type MusicTrack = {
  id: string;
  client_id: number | null; // null = house library
  title: string;
  artist: string;
  mood: string[];
  rights_note: string;
  storage_path: string;
  status: "uploaded" | "ready" | "failed";
  error: string | null;
  duration_s: number | null;
  bpm: number | null;
  start_s: number;
  active: boolean;
  created_at: string;
};
export type MusicTrackView = MusicTrack & { play_url: string | null; client_name: string | null };

export const BRAND_BUCKET = "video-brand";
export const LOGO_MIME_TYPES = ["image/png", "image/jpeg", "image/webp"] as const;
export const LOGO_MAX_BYTES = 10 * 1024 * 1024; // 10 MB
export const BRAND_FONTS = ["classic", "poppins", "anton", "bebas", "archivo", "serif"] as const;
export type BrandFont = (typeof BRAND_FONTS)[number];
export const BRAND_FONT_LABEL: Record<BrandFont, string> = {
  classic: "Classic sans (DejaVu Sans Bold)",
  poppins: "Modern rounded (Poppins Bold)",
  anton: "Tall condensed (Anton)",
  bebas: "All caps poster (Bebas Neue)",
  archivo: "Heavy and wide (Archivo Black)",
  serif: "Elegant serif (DM Serif Display)",
};
export const LOGO_POSITIONS = ["top_left", "top_right", "bottom_left", "bottom_right"] as const;
export type LogoPosition = (typeof LOGO_POSITIONS)[number];
export const LOGO_POSITION_LABEL: Record<LogoPosition, string> = {
  top_left: "Top left",
  top_right: "Top right",
  bottom_left: "Bottom left",
  bottom_right: "Bottom right",
};

export type BrandKit = {
  client_id: number;
  logo_path: string | null;
  watermark: boolean;
  logo_position: LogoPosition;
  logo_scale: number;
  logo_opacity: number;
  primary_color: string | null;
  accent_color: string | null;
  font: BrandFont;
  end_card: boolean;
  end_card_text: string;
  end_card_s: number;
  end_card_bg: string;
};
export type BrandKitView = BrandKit & { exists: boolean; logo_url: string | null };

export function defaultBrandKit(clientId: number): BrandKit {
  return {
    client_id: clientId,
    logo_path: null,
    watermark: true,
    logo_position: "top_right",
    logo_scale: 0.18,
    logo_opacity: 0.85,
    primary_color: null,
    accent_color: null,
    font: "classic",
    end_card: false,
    end_card_text: "",
    end_card_s: 2,
    end_card_bg: "#000000",
  };
}

// Same rule as the worker (brand.text_on): black or white, whichever reads
// better on the colour.
export function textOn(hex: string): "#000000" | "#FFFFFF" {
  const c = hex.replace("#", "");
  const lin = (i: number) => {
    const v = parseInt(c.slice(i, i + 2), 16) / 255;
    return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * lin(0) + 0.7152 * lin(2) + 0.0722 * lin(4);
  return (lum + 0.05) / 0.05 > 1.05 / (lum + 0.05) ? "#000000" : "#FFFFFF";
}

export const CAPTION_STYLES = ["bold", "karaoke", "boxed", "minimal"] as const;
export type CaptionStyle = (typeof CAPTION_STYLES)[number];
export const CAPTION_STYLE_LABEL: Record<CaptionStyle, string> = {
  bold: "Bold",
  karaoke: "Word by word",
  boxed: "Boxed",
  minimal: "Minimal",
};
export type CaptionLine = {
  start: number;
  end: number;
  text: string;
  asset_id: string | null;
  src_start: number;
  src_end: number;
};

export const MOODS = ["Upbeat", "Chill", "Emotional", "Luxury", "Fun", "Dramatic", "Acoustic", "Electronic"] as const;

// How long before deletion the "back up your originals" prompt appears.
export const RETENTION_WARNING_DAYS = 14;
export const RETENTION_DAYS = 90;

export type ProjectStatus =
  | "draft"
  | "analysing"
  | "analysed"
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
  kind?: "project" | "single"; // "single" = made with Make one video
  upload_link_id?: string | null; // sent in through an upload link (no sign-in)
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
  analysis: AnalysisReport | Record<string, never>;
  brief_version: number;
  plan: PlanSummary | Record<string, never>;
  plan_approved_at: string | null;
  export_path: string | null;
  export_at: string | null;
  music_track_id: string | null;
  beat_sync: boolean;
  music_volume: number;
  captions: boolean;
  caption_style: CaptionStyle;
  branding: boolean;
  created_at: string;
  updated_at: string;
};

export type PlanSummary = {
  generated_at: string;
  requested: number | null;
  planned: number;
  reason: string;
  notes: string;
  dropped: { title: string; reason: string }[];
  candidates: number;
  unused_relevant: number;
  instruction: string;
  force_count: boolean;
  brief_version: number;
};

export const BACKGROUND_MODES = ["blur", "colour", "image"] as const;
export type BackgroundMode = (typeof BACKGROUND_MODES)[number];
export const BACKGROUND_MODE_LABEL: Record<BackgroundMode, string> = {
  blur: "Blur it",
  colour: "Solid colour",
  image: "Picture",
};
export type ShotBackground = {
  mode: BackgroundMode;
  colour?: string;
  image_path?: string;
  image_url?: string | null;
  // Keep everything below this line as it was (a table or counter): share of
  // the frame height from the top. null = replace the whole background.
  keep_below: number | null;
  // The cut-out: made on the GPU worker, then a preview still of the result.
  status: "working" | "ready" | "failed" | null;
  error: string | null;
  preview_url: string | null;
  preview_current: boolean; // the preview shows the background chosen now
};

export type ShotView = {
  id: string;
  position: number;
  segment_id: string | null;
  asset_id: string;
  filename: string;
  src_start_s: number;
  src_end_s: number;
  role: string | null;
  enhance: Record<string, boolean>;
  description: string | null;
  shot_type: string | null;
  thumbnail_url: string | null;
  preview_url: string | null;
  locked: boolean;
  crop: { cx0?: number; cy0?: number; cx1?: number; cy1?: number; zoom?: number; auto?: boolean };
  audio: { keep?: boolean; gain?: number };
  asset_duration_s: number | null;
  src_w: number | null; // upright size (after rotation)
  src_h: number | null;
  rotation: number;
  has_audio: boolean;
  text: string | null; // the on-screen line the style wrote for this shot
  style: TypeStyle | null; // this shot's own text style (overrides the reel's)
  background: ShotBackground | null; // removed / replaced background (null = original)
  beat: string | null; // the style's story beat for this shot, e.g. "Hook"
};

export type ReelView = {
  id: string;
  position: number;
  title: string;
  theme: string;
  purpose: string;
  target_duration_s: number | null;
  duration_s: number | null;
  aspect_ratio: string;
  status: ReelStatus;
  error: string | null;
  version: number;
  rendered_version: number | null;
  rendered_at: string | null;
  settings: {
    hook_text?: string;
    cta_text?: string;
    show_text?: boolean;
    notes?: string[];
    style?: string | null;
    // Absent = follow the project's style.
    style_id?: string;
    text_mode?: "none" | "hook_cta" | "story";
    post_caption?: string;
    hashtags?: string[];
    made_from_preview?: string[];
    last_instruction?: string;
    last_edit_summary?: string;
    look?: { grade?: Grade; transition?: Transition };
    look_used?: ReelLook;
    // Absent = follow the project. track_id null = no music on this reel.
    music?: { track_id?: string | null; beat_sync?: boolean; volume?: number };
    music_used?: { track_id: string; title: string; beat_sync: boolean; volume: number } | null;
    // Absent = follow the project.
    captions?: { enabled?: boolean; style?: CaptionStyle };
    // How the story text and the spoken captions look (separately).
    text_style?: TypeStyle;
    caption_text?: TypeStyle;
    captions_used?: { style: CaptionStyle; lines: number } | null;
    caption_lines?: CaptionLine[];
    // Absent = follow the project.
    branding?: { enabled?: boolean };
    branding_used?: {
      watermark: boolean;
      font: BrandFont;
      primary: string | null;
      accent: string | null;
      end_card: boolean;
    } | null;
  };
  play_url: string | null;
  download_url: string | null;
  poster_url: string | null;
  captions_url: string | null;
  shots: ShotView[];
};

export type ReelStatus = "planned" | "queued" | "rendering" | "ready" | "failed";

export const ROLE_LABEL: Record<string, string> = {
  hook: "Opening",
  build: "",
  detail: "Detail",
  payoff: "Payoff",
  close: "Ending",
};

export type MustHaveResult = { id: string; text: string; found: number; segment_ids: string[] };

export type AnalysisReport = {
  brief_version: number;
  generated_at: string;
  requirements: {
    summary: string;
    themes: string[];
    must_haves: { id: string; text: string }[];
    avoid: { id: string; text: string }[];
    key_messages: string[];
  };
  stats: {
    files: number;
    files_analysed: number;
    files_failed: number;
    footage_s: number;
    segments: number;
    usable: number;
    relevant: number;
    excluded_technical: number;
    excluded_avoid: number;
  };
  must_haves: MustHaveResult[];
  missing: MustHaveResult[];
  categories: { name: string; count: number; segment_ids: string[] }[];
  excluded_reasons: Record<string, number>;
};

export type SegmentMatch = {
  relevance: number;
  brand: number;
  similarity: number;
  must_have: string[];
  category: string | null;
  rationale: string | null;
  avoid_hit: boolean;
};

export type SegmentView = {
  id: string;
  asset_id: string;
  filename: string;
  start_s: number;
  end_s: number;
  description: string | null;
  shot_type: string | null;
  flags: string[];
  fixable: string[];
  usable: boolean;
  unusable_reason: string | null;
  score_technical: number | null;
  score_interest: number | null;
  thumbnail_url: string | null;
  preview_url: string | null;
  rotation: number;
  match: SegmentMatch | null;
};

export const FLAG_LABEL: Record<string, string> = {
  shaky: "Shaky",
  soft_focus: "Soft focus",
  motion_blur: "Motion blur",
  dark: "Dark",
  overexposed: "Overexposed",
  camera_repositioning: "Camera moving",
  smooth_movement: "Smooth movement",
};

export const FIX_LABEL: Record<string, string> = {
  stabilise: "can stabilise",
  brighten: "can brighten",
  sharpen: "can sharpen",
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
  analysed_at: string | null;
  ai_summary: string | null;
  // Degrees clockwise the picture is turned to stand upright (camera held
  // sideways, no flag in the file). null = not checked yet. Set by analysis
  // or the Rotate button. Not `rotation`: that's the file's own flag, which
  // ingest already applies.
  upright_turn: number | null;
  rotation_source: "auto" | "manual" | null;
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
  grade: Grade;
  transition: Transition;
  transition_s: number;
  text_style: TextStyle;
  match_shots: boolean;
  // The rest of the style: how the reel's story and words are written.
  recipe: StyleRecipe | null;
  status: "draft" | "approved" | "rejected";
  source: "curated" | "research";
  researched_at: string | null;
};

export type StyleRecipe = {
  beats?: { name: string; goal: string }[];
  hook_formula?: string;
  text_mode?: "none" | "hook_cta" | "story";
  caption_style?: CaptionStyle | null;
  font?: BrandFont | null;
  music_mood?: string;
  post_caption?: { tone?: string; hashtags?: number };
  why_trending?: string;
};

// A style with a recipe writes the reel's words (hook, story text, caption).
export function hasRecipe(p: Pick<StylePreset, "recipe"> | null | undefined): boolean {
  return Boolean(p?.recipe && Object.keys(p.recipe).length > 0);
}

// The look of a reel (set by its style, overridable per reel).
export const GRADES = ["natural", "warm", "cool", "cinematic", "punchy", "soft", "mono"] as const;
export type Grade = (typeof GRADES)[number];
export const GRADE_LABEL: Record<Grade, string> = {
  natural: "Natural",
  warm: "Warm",
  cool: "Cool",
  cinematic: "Cinematic",
  punchy: "Punchy",
  soft: "Soft & faded",
  mono: "Black & white",
};
export const TRANSITIONS = ["cut", "crossfade", "dip"] as const;
export type Transition = (typeof TRANSITIONS)[number];
export const TRANSITION_LABEL: Record<Transition, string> = {
  cut: "Straight cuts",
  crossfade: "Crossfade",
  dip: "Fade through black",
};
export const TEXT_STYLES = ["bold_box", "clean", "outline"] as const;
export type TextStyle = (typeof TEXT_STYLES)[number];
export const TEXT_STYLE_LABEL: Record<TextStyle, string> = {
  bold_box: "White on dark box",
  clean: "Clean with shadow",
  outline: "Outlined",
};
export type ReelLook = {
  grade: Grade;
  transition: Transition;
  transition_s: number;
  text_style: TextStyle;
  match_shots: boolean;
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
  analysed: "Footage analysed",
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

// Job errors are written for engineers; keep the first line, drop tracebacks.
export const GEMINI_OUT_OF_CREDIT =
  "Gemini (footage analysis) has run out of credit. Add billing or raise the limit for this API key at aistudio.google.com, then press Retry on the clips.";

// Gemini said its quota/credit is spent (new worker message, or the raw
// "Gemini 429 … exceeded your current quota" from before it existed).
export function isOutOfCredit(error: string | null | undefined): boolean {
  if (!error) return false;
  return error.startsWith("Gemini (footage analysis) has run out of credit") ||
    (/Gemini 429/.test(error) && /quota|billing/i.test(error));
}

export function friendlyJobError(error: string): string {
  if (isOutOfCredit(error)) return GEMINI_OUT_OF_CREDIT;
  const first = error.split("\n")[0].trim();
  return first.length > 160 ? `${first.slice(0, 157)}…` : first;
}
