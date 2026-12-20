"use client";

import * as tus from "tus-js-client";
import { createClient } from "@/lib/supabase/client";
import {
  BRAND_BUCKET,
  LOGO_MAX_BYTES,
  LOGO_MIME_TYPES,
  MUSIC_BUCKET,
  MUSIC_EXTENSIONS,
  MUSIC_MAX_BYTES,
  ORIGINALS_BUCKET,
  VIDEO_EXTENSIONS,
  VIDEO_MAX_BYTES,
  VIDEO_MIME_BY_EXT,
  formatBytes,
} from "@/lib/video/types";

// Originals go browser → Supabase Storage directly over TUS (resumable, 6 MB
// chunks), so multi-GB camera files never touch Vercel. The bucket is private.
const CHUNK = 6 * 1024 * 1024;

export function videoExtension(file: File): string {
  return file.name.split(".").pop()?.toLowerCase() ?? "";
}

/** Returns an error message, or null when the file can be uploaded. */
export function validateVideoFile(file: File): string | null {
  const ext = videoExtension(file);
  if (!(VIDEO_EXTENSIONS as readonly string[]).includes(ext)) {
    return "Only MP4, MOV and WebM videos are supported";
  }
  if (file.size <= 0) return "This file is empty";
  if (file.size > VIDEO_MAX_BYTES) return `Too large — the limit is ${formatBytes(VIDEO_MAX_BYTES)}`;
  return null;
}

export type UploadHandle = {
  promise: Promise<{ storagePath: string; mimeType: string }>;
  abort: () => void;
};

export function startVideoUpload(
  file: File,
  clientId: number,
  projectId: string,
  onProgress: (percent: number) => void
): UploadHandle {
  const ext = videoExtension(file);
  const mimeType = file.type || VIDEO_MIME_BY_EXT[ext] || "video/mp4";
  return startTusUpload(file, ORIGINALS_BUCKET, `${clientId}/${projectId}/${newId()}.${ext}`, mimeType, onProgress);
}

// ── Music ───────────────────────────────────────────────────────────────────

const AUDIO_MIME_BY_EXT: Record<string, string> = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
  ogg: "audio/ogg",
};

/** Returns an error message, or null when the file can be uploaded. */
export function validateMusicFile(file: File): string | null {
  const ext = videoExtension(file);
  if (!(MUSIC_EXTENSIONS as readonly string[]).includes(ext)) return "Use an MP3, WAV, M4A, AAC, FLAC or OGG file";
  if (file.size <= 0) return "This file is empty";
  if (file.size > MUSIC_MAX_BYTES) return `Too large — the limit is ${formatBytes(MUSIC_MAX_BYTES)}`;
  return null;
}

/** folder: "house" for the shared library, or the client id. */
export function startMusicUpload(file: File, folder: string, onProgress: (percent: number) => void): UploadHandle {
  const ext = videoExtension(file);
  const mimeType = AUDIO_MIME_BY_EXT[ext] || file.type || "audio/mpeg";
  return startTusUpload(file, MUSIC_BUCKET, `${folder}/${newId()}.${ext}`, mimeType, onProgress);
}

// ── Shared ──────────────────────────────────────────────────────────────────

function newId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

// Signed-in staff: the session's token authorises the upload (bucket RLS).
async function sessionAuth(): Promise<{ endpoint: string; headers: Record<string, string> }> {
  const supabase = createClient();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) throw new Error("You've been signed out — sign in and try again");
  return {
    endpoint: `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/upload/resumable`,
    headers: { authorization: `Bearer ${session.access_token}`, "x-upsert": "false" },
  };
}

/** No sign-in (upload links): a one-off token the server signed for exactly
 *  this path. Valid for 2 hours. */
export function startSignedVideoUpload(
  file: File,
  storagePath: string,
  signature: string,
  mimeType: string,
  onProgress: (percent: number) => void
): UploadHandle {
  return startTusUpload(file, ORIGINALS_BUCKET, storagePath, mimeType, onProgress, async () => ({
    endpoint: `${process.env.NEXT_PUBLIC_SUPABASE_URL}/storage/v1/upload/resumable/sign`,
    headers: {
      apikey: process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ?? "",
      "x-signature": signature,
      "x-upsert": "false",
    },
  }));
}

function startTusUpload(
  file: File,
  bucketName: string,
  storagePath: string,
  mimeType: string,
  onProgress: (percent: number) => void,
  auth: () => Promise<{ endpoint: string; headers: Record<string, string> }> = sessionAuth
): UploadHandle {
  let upload: tus.Upload | null = null;
  let aborted = false;

  const promise = (async () => {
    const { endpoint, headers } = await auth();

    await new Promise<void>((resolve, reject) => {
      upload = new tus.Upload(file, {
        endpoint,
        retryDelays: [0, 3000, 5000, 10000, 20000, 30000],
        headers,
        uploadDataDuringCreation: true,
        removeFingerprintOnSuccess: true,
        metadata: {
          bucketName,
          objectName: storagePath,
          contentType: mimeType,
          cacheControl: "3600",
        },
        chunkSize: CHUNK,
        onError: (err) => reject(err),
        onProgress: (sent, total) => {
          if (total > 0) onProgress(Math.min(99, Math.round((sent / total) * 100)));
        },
        onSuccess: () => resolve(),
      });
      if (aborted) return reject(new Error("Cancelled"));
      upload.start();
    });

    onProgress(100);
    return { storagePath, mimeType };
  })();

  return {
    promise,
    abort: () => {
      aborted = true;
      void upload?.abort(true);
    },
  };
}

const LOGO_EXT: Record<string, string> = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp" };

/** Returns an error message, or null when the logo can be uploaded. */
export function validateLogoFile(file: File): string | null {
  if (!(LOGO_MIME_TYPES as readonly string[]).includes(file.type)) {
    return "Use a PNG (best: with a transparent background), JPG or WebP image";
  }
  if (file.size <= 0) return "This file is empty";
  if (file.size > LOGO_MAX_BYTES) return `Too large — the limit is ${formatBytes(LOGO_MAX_BYTES)}`;
  return null;
}

/** Small file → one plain upload to the private brand bucket. Returns the path. */
export async function uploadBrandLogo(file: File, clientId: number): Promise<string> {
  const path = `${clientId}/logo-${newId()}.${LOGO_EXT[file.type] ?? "png"}`;
  const { error } = await createClient()
    .storage.from(BRAND_BUCKET)
    .upload(path, file, { contentType: file.type, upsert: false });
  if (error) throw error;
  return path;
}

/** Returns an error message, or null when the picture can be a background. */
export function validateBackgroundImage(file: File): string | null {
  if (!(LOGO_MIME_TYPES as readonly string[]).includes(file.type)) return "Use a JPG, PNG or WebP picture";
  if (file.size <= 0) return "This file is empty";
  if (file.size > LOGO_MAX_BYTES) return `Too large — the limit is ${formatBytes(LOGO_MAX_BYTES)}`;
  return null;
}

/** A picture to put behind shots, kept with the client's brand files. Returns the path. */
export async function uploadBackgroundImage(file: File, clientId: number): Promise<string> {
  const path = `${clientId}/backgrounds/${newId()}.${LOGO_EXT[file.type] ?? "jpg"}`;
  const { error } = await createClient()
    .storage.from(BRAND_BUCKET)
    .upload(path, file, { contentType: file.type, upsert: false });
  if (error) throw error;
  return path;
}

export function friendlyUploadError(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/cancel/i.test(msg)) return "Cancelled";
  if (/413|payload too large|maximum allowed size/i.test(msg)) {
    return "Storage rejected the file size — the project's upload limit needs raising";
  }
  if (/mime|415/i.test(msg)) return "This file type isn't accepted";
  if (/401|403|row-level security/i.test(msg)) return "Not allowed to upload — try signing in again";
  if (/network|failed to fetch/i.test(msg)) return "Connection lost — try again";
  return "Upload failed — try again";
}
