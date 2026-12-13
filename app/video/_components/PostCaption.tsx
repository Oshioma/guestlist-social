"use client";

import { useState } from "react";

// The written caption to publish under a reel (written by the style), with
// its hashtags, and a button that copies both ready to paste.
export default function PostCaption({
  caption,
  hashtags,
  compact = false,
}: {
  caption?: string | null;
  hashtags?: string[] | null;
  compact?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const tags = (hashtags ?? []).join(" ");
  const full = [caption?.trim(), tags].filter(Boolean).join("\n\n");
  if (!full) return null;

  async function copy() {
    try {
      await navigator.clipboard.writeText(full);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  }

  return (
    <div className={compact ? "space-y-1" : "space-y-2 rounded-2xl border border-zinc-200 bg-white px-5 py-4"}>
      <div className="flex items-center justify-between gap-3">
        <span className={compact ? "text-base font-medium text-zinc-500" : "text-lg font-semibold"}>Post caption</span>
        <button type="button" onClick={copy} className="text-base font-medium text-zinc-700 underline hover:text-zinc-900">
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
      {caption?.trim() && (
        <p className={`whitespace-pre-line text-zinc-700 ${compact ? "line-clamp-4 text-base" : "text-lg"}`}>{caption}</p>
      )}
      {tags && <p className={`text-sky-700 ${compact ? "text-base" : "text-lg"}`}>{tags}</p>}
    </div>
  );
}
