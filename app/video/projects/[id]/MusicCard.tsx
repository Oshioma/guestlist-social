"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import type { MusicTrackView } from "@/lib/video/types";
import { saveProjectMusic } from "../../actions";
import { Toggle } from "../../_components/ProjectForm";
import { Card } from "../../_components/ui";

// Saves as soon as something changes (no typing, so no draft needed).
export default function MusicCard({
  projectId,
  tracks,
  trackId,
  beatSync,
  volume,
}: {
  projectId: string;
  tracks: MusicTrackView[];
  trackId: string | null;
  beatSync: boolean;
  volume: number;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [vol, setVol] = useState(volume);
  const chosen = tracks.find((t) => t.id === trackId) ?? null;

  const save = (next: { trackId?: string | null; beatSync?: boolean; volume?: number }) =>
    start(async () => {
      setError(null);
      const r = await saveProjectMusic({
        projectId,
        trackId: next.trackId !== undefined ? next.trackId : trackId,
        beatSync: next.beatSync ?? beatSync,
        volume: next.volume ?? vol,
      });
      if (!r.ok) setError(r.error);
    });

  const usable = tracks.filter((t) => t.status !== "failed");

  return (
    <Card className="space-y-3">
      <div className="flex items-baseline justify-between">
        <h2 className="text-base font-semibold">Music</h2>
        <Link href="/video/music" className="text-xs text-zinc-500 underline">
          Music library
        </Link>
      </div>
      {usable.length === 0 ? (
        <p className="text-sm text-zinc-500">
          No tracks yet. <Link href="/video/music" className="underline">Add one</Link> to put music under these reels.
        </p>
      ) : (
        <>
          <select
            className="w-full rounded-lg border border-zinc-200 bg-white px-2 py-2 text-sm disabled:opacity-50"
            disabled={pending}
            value={trackId ?? ""}
            onChange={(e) => save({ trackId: e.target.value || null })}
          >
            <option value="">No music (the footage&apos;s own sound)</option>
            {usable.map((t) => (
              <option key={t.id} value={t.id}>
                {t.title}
                {t.artist ? ` · ${t.artist}` : ""}
                {t.bpm ? ` · ${Math.round(Number(t.bpm))} BPM` : t.status === "uploaded" ? " · still listening…" : ""}
                {t.client_id != null ? " (this client)" : ""}
              </option>
            ))}
          </select>
          {chosen && (
            <div className="space-y-3">
              {chosen.play_url && <audio src={chosen.play_url} controls preload="none" className="h-9 w-full" />}
              <Toggle
                checked={beatSync}
                onChange={(v) => save({ beatSync: v })}
                label="Cut to the beat"
                hint="Nudges each cut onto the nearest beat. Locked shots keep their exact length."
              />
              <label className="flex items-center gap-3 text-sm">
                <span className="text-zinc-500">Music volume</span>
                <input
                  type="range"
                  min={0}
                  max={1.5}
                  step={0.05}
                  value={vol}
                  disabled={pending}
                  onChange={(e) => setVol(Number(e.target.value))}
                  onPointerUp={() => vol !== volume && save({ volume: vol })}
                  onKeyUp={() => vol !== volume && save({ volume: vol })}
                  className="flex-1"
                />
                <span className="w-10 text-right text-zinc-600">{Math.round(vol * 100)}%</span>
              </label>
              <p className="text-xs text-zinc-500">
                The music dips automatically when someone speaks. Changing music marks made reels to be made again.
              </p>
            </div>
          )}
          {chosen?.status === "uploaded" && (
            <p className="text-xs text-amber-700">Still listening to this track. Reels made now won&apos;t have it yet.</p>
          )}
        </>
      )}
      {error && <p className="text-xs text-rose-700">{error}</p>}
    </Card>
  );
}
