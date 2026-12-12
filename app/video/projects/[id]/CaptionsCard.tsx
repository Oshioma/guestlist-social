"use client";

import { useState, useTransition } from "react";
import { CAPTION_STYLES, CAPTION_STYLE_LABEL, type CaptionStyle } from "@/lib/video/types";
import { saveProjectCaptions } from "../../actions";
import { Toggle } from "../../_components/ProjectForm";
import { Card, Chip } from "../../_components/ui";

// Saves as soon as something changes (no typing, so no draft needed).
export default function CaptionsCard({
  projectId,
  enabled,
  style,
}: {
  projectId: string;
  enabled: boolean;
  style: CaptionStyle;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const save = (next: { enabled?: boolean; style?: CaptionStyle }) =>
    start(async () => {
      setError(null);
      const r = await saveProjectCaptions({
        projectId,
        enabled: next.enabled ?? enabled,
        style: next.style ?? style,
      });
      if (!r.ok) setError(r.error);
    });

  return (
    <Card className="space-y-3">
      <h2 className="text-base font-semibold">Captions</h2>
      <Toggle
        checked={enabled}
        onChange={(v) => save({ enabled: v })}
        label="Add captions"
        hint="What people say is written on screen. Most people watch with the sound off."
      />
      {enabled && (
        <div className="flex flex-wrap gap-2">
          {CAPTION_STYLES.map((s) => (
            <Chip key={s} active={style === s} onClick={() => !pending && save({ style: s })}>
              {CAPTION_STYLE_LABEL[s]}
            </Chip>
          ))}
        </div>
      )}
      {enabled && (
        <p className="text-xs text-zinc-500">
          Only shots that keep their own sound get captions. Fix any wrong words in each reel&apos;s editor.
        </p>
      )}
      {error && <p className="text-xs text-rose-700">{error}</p>}
    </Card>
  );
}
