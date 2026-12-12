"use client";

import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { MOODS, formatBytes, formatDuration, type MusicTrackView } from "@/lib/video/types";
import type { ClientOption } from "@/lib/video/server";
import { deleteMusicTrack, registerMusicTrack, retryMusicTrack, setMusicTrackActive } from "../actions";
import { friendlyUploadError, startMusicUpload, validateMusicFile, type UploadHandle } from "../lib/uploadVideo";
import { Card, Chip, Pill, inputCls, primaryBtn, secondaryBtn } from "../_components/ui";
import { useDraft } from "../_components/useDraft";

type Form = {
  scope: "house" | number; // house library, or one client
  title: string;
  artist: string;
  mood: string[];
  rightsNote: string;
};

const EMPTY: Form = { scope: "house", title: "", artist: "", mood: [], rightsNote: "" };

export default function MusicLibrary({ tracks, clients }: { tracks: MusicTrackView[]; clients: ClientOption[] }) {
  const router = useRouter();
  // The text fields survive a refresh; the chosen file can't (browsers don't allow it).
  const form = useDraft<Form>("video:music-upload", EMPTY);
  const f = form.value;
  const [file, setFile] = useState<File | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const handle = useRef<UploadHandle | null>(null);
  const [filter, setFilter] = useState<"all" | "house" | number>("all");

  function pick(fl: FileList | null) {
    const picked = fl?.[0];
    if (!picked) return;
    const err = validateMusicFile(picked);
    if (err) {
      setError(err);
      setFile(null);
      return;
    }
    setError(null);
    setFile(picked);
    if (!f.title.trim()) form.set({ ...f, title: picked.name.replace(/\.[^.]+$/, "").replace(/[_-]+/g, " ") });
  }

  async function upload() {
    if (!file) return;
    setError(null);
    setProgress(0);
    const folder = f.scope === "house" ? "house" : String(f.scope);
    try {
      handle.current = startMusicUpload(file, folder, setProgress);
      const { storagePath, mimeType } = await handle.current.promise;
      const r = await registerMusicTrack({
        clientId: f.scope === "house" ? null : f.scope,
        storagePath,
        filename: file.name,
        sizeBytes: file.size,
        mimeType,
        title: f.title,
        artist: f.artist,
        mood: f.mood,
        rightsNote: f.rightsNote,
      });
      if (!r.ok) throw new Error(r.error);
      form.clear();
      setFile(null);
      router.refresh();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(/upload|network|413|415|401|403|cancel/i.test(msg) ? friendlyUploadError(e) : msg);
    } finally {
      setProgress(null);
      handle.current = null;
    }
  }

  const run = (fn: () => Promise<{ ok: boolean; error?: string }>) =>
    start(async () => {
      const r = await fn();
      if (!r.ok) setError(r.error ?? "Something went wrong");
    });

  const shown = tracks.filter((t) =>
    filter === "all" ? true : filter === "house" ? t.client_id == null : t.client_id === filter
  );
  const uploading = progress !== null;
  const canUpload = Boolean(file) && f.title.trim().length > 0 && f.rightsNote.trim().length >= 3 && !uploading;

  return (
    <div className="space-y-6">
      <Card className="space-y-4">
        <h2 className="text-base font-semibold">Add a track</h2>
        {form.restored && !file && (
          <p className="text-xs text-amber-700">Restored what you typed. Choose the file again to finish.</p>
        )}
        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-dashed border-zinc-300 px-4 py-3 text-sm hover:border-zinc-400">
          <span className="truncate">
            {file ? `${file.name} · ${formatBytes(file.size)}` : "Choose an MP3, WAV, M4A, AAC, FLAC or OGG file"}
          </span>
          <span className={secondaryBtn}>Choose file</span>
          <input
            type="file"
            accept=".mp3,.wav,.m4a,.aac,.flac,.ogg,audio/*"
            className="hidden"
            disabled={uploading}
            onChange={(e) => pick(e.target.files)}
          />
        </label>
        <div className="grid gap-3 sm:grid-cols-2">
          <input
            className={inputCls}
            placeholder="Title"
            maxLength={120}
            value={f.title}
            onChange={(e) => form.set({ ...f, title: e.target.value })}
          />
          <input
            className={inputCls}
            placeholder="Artist (optional)"
            maxLength={120}
            value={f.artist}
            onChange={(e) => form.set({ ...f, artist: e.target.value })}
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm text-zinc-500">Mood</span>
          {MOODS.map((m) => (
            <Chip
              key={m}
              active={f.mood.includes(m)}
              onClick={() =>
                form.set({ ...f, mood: f.mood.includes(m) ? f.mood.filter((x) => x !== m) : [...f.mood, m] })
              }
            >
              {m}
            </Chip>
          ))}
        </div>
        <label className="flex flex-wrap items-center gap-2 text-sm">
          <span className="text-zinc-500">Who can use it</span>
          <select
            className="rounded-lg border border-zinc-200 bg-white px-2 py-1.5"
            value={String(f.scope)}
            onChange={(e) => form.set({ ...f, scope: e.target.value === "house" ? "house" : Number(e.target.value) })}
          >
            <option value="house">Every client (house library)</option>
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                Only {c.name}
              </option>
            ))}
          </select>
        </label>
        <input
          className={inputCls}
          placeholder="Where the licence comes from, e.g. 'Epidemic Sound subscription' or 'Client's own track'"
          maxLength={300}
          value={f.rightsNote}
          onChange={(e) => form.set({ ...f, rightsNote: e.target.value })}
        />
        <p className="text-xs text-zinc-500">
          Only add music you&apos;re allowed to use in client posts. Instagram and TikTok mute or remove posts with
          unlicensed music.
        </p>
        {error && <p className="text-sm text-rose-700">{error}</p>}
        <div className="flex items-center gap-3">
          <button className={primaryBtn} disabled={!canUpload} onClick={upload}>
            {uploading ? `Uploading ${progress}%` : "Add track"}
          </button>
          {uploading && (
            <button className="text-sm text-zinc-500 underline" onClick={() => handle.current?.abort()}>
              Cancel
            </button>
          )}
          {!uploading && form.dirty && (
            <button
              className="text-sm text-zinc-500 underline"
              onClick={() => {
                form.clear();
                setFile(null);
              }}
            >
              Clear
            </button>
          )}
        </div>
      </Card>

      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Chip active={filter === "all"} onClick={() => setFilter("all")}>
          All
        </Chip>
        <Chip active={filter === "house"} onClick={() => setFilter("house")}>
          House library
        </Chip>
        {[...new Map(tracks.filter((t) => t.client_id != null).map((t) => [t.client_id as number, t.client_name])).entries()].map(
          ([id, name]) => (
            <Chip key={id} active={filter === id} onClick={() => setFilter(id)}>
              {name ?? `Client ${id}`}
            </Chip>
          )
        )}
      </div>

      <Card className="divide-y divide-zinc-100 p-0">
        {shown.length === 0 && <p className="px-5 py-6 text-sm text-zinc-500">No tracks yet.</p>}
        {shown.map((t) => (
          <div key={t.id} className={`space-y-2 px-5 py-4 ${t.active ? "" : "opacity-50"}`}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2 font-medium">
                  {t.title}
                  {t.artist && <span className="font-normal text-zinc-500">· {t.artist}</span>}
                  {t.status === "uploaded" && <Pill tone="blue">Listening…</Pill>}
                  {t.status === "failed" && <Pill tone="red">Couldn&apos;t read</Pill>}
                  {!t.active && <Pill>Hidden</Pill>}
                </div>
                <div className="mt-0.5 text-xs text-zinc-500">
                  {t.client_id == null ? "House library" : `Only ${t.client_name ?? "one client"}`}
                  {t.duration_s ? ` · ${formatDuration(Number(t.duration_s))}` : ""}
                  {t.bpm ? ` · ${Math.round(Number(t.bpm))} BPM` : ""}
                  {t.mood.length ? ` · ${t.mood.join(", ")}` : ""}
                </div>
                <div className="mt-0.5 text-xs text-zinc-400">Licence: {t.rights_note}</div>
                {t.error && <div className="mt-1 text-xs text-amber-700">{t.error}</div>}
              </div>
              <div className="flex shrink-0 gap-3 text-sm">
                {t.status === "failed" && (
                  <button className="text-zinc-600 hover:text-zinc-900" disabled={pending} onClick={() => run(() => retryMusicTrack(t.id))}>
                    Try again
                  </button>
                )}
                <button
                  className="text-zinc-600 hover:text-zinc-900"
                  disabled={pending}
                  onClick={() => run(() => setMusicTrackActive(t.id, !t.active))}
                >
                  {t.active ? "Hide" : "Show"}
                </button>
                <button
                  className="text-zinc-400 hover:text-rose-600"
                  disabled={pending}
                  onClick={() => {
                    if (confirm(`Delete “${t.title}”? Reels using it will be made without music next time.`)) {
                      run(() => deleteMusicTrack(t.id));
                    }
                  }}
                >
                  Delete
                </button>
              </div>
            </div>
            {t.play_url && <audio src={t.play_url} controls preload="none" className="h-9 w-full" />}
          </div>
        ))}
      </Card>
    </div>
  );
}
