"use client";

// Files chosen on the New project screen are handed to the project page's
// uploader across a client-side navigation (File objects can't be serialised
// into a URL or draft). Lives in module memory only — a hard refresh drops it,
// and the project page simply shows the empty drop zone.
const pending = new Map<string, File[]>();

export function setPendingUploads(projectId: string, files: File[]) {
  if (files.length) pending.set(projectId, files);
}

export function takePendingUploads(projectId: string): File[] {
  const files = pending.get(projectId) ?? [];
  pending.delete(projectId);
  return files;
}
