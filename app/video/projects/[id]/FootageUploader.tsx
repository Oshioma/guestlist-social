"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { formatBytes } from "@/lib/video/types";
import { registerVideoAsset } from "../../actions";
import { friendlyUploadError, startVideoUpload, validateVideoFile, type UploadHandle } from "../../lib/uploadVideo";
import { takePendingUploads } from "../../_components/pendingUploads";
import { DropZone } from "../../_components/ProjectForm";

type Item = {
  key: string;
  file: File;
  progress: number;
  state: "waiting" | "uploading" | "saving" | "done" | "error";
  error?: string;
};

// Two at a time keeps the browser responsive and still saturates most uplinks.
const PARALLEL = 2;

class RegisterError extends Error {}

export default function FootageUploader({ projectId, clientId }: { projectId: string; clientId: number }) {
  const router = useRouter();
  const [items, setItems] = useState<Item[]>([]);
  const [rejected, setRejected] = useState<string[]>([]);
  const handles = useRef(new Map<string, UploadHandle>());
  const started = useRef(new Set<string>());

  const patch = (key: string, p: Partial<Item>) =>
    setItems((cur) => cur.map((i) => (i.key === key ? { ...i, ...p } : i)));

  const add = useCallback((files: File[] | FileList) => {
    const ok: Item[] = [];
    const bad: string[] = [];
    for (const f of Array.from(files)) {
      const err = validateVideoFile(f);
      if (err) bad.push(`${f.name}: ${err}`);
      else ok.push({ key: `${f.name}-${f.size}-${f.lastModified}-${Math.random()}`, file: f, progress: 0, state: "waiting" });
    }
    setRejected(bad);
    setItems((cur) => [...cur, ...ok]);
  }, []);

  // Files picked on the New project screen.
  useEffect(() => {
    const pending = takePendingUploads(projectId);
    if (pending.length) add(pending);
  }, [projectId, add]);

  // Simple scheduler: start waiting items while fewer than PARALLEL are active.
  useEffect(() => {
    const active = items.filter((i) => i.state === "uploading" || i.state === "saving").length;
    const next = items.filter((i) => i.state === "waiting").slice(0, Math.max(0, PARALLEL - active));
    for (const item of next) {
      if (started.current.has(item.key)) continue;
      started.current.add(item.key);
      patch(item.key, { state: "uploading" });
      const h = startVideoUpload(item.file, clientId, projectId, (p) => patch(item.key, { progress: p }));
      handles.current.set(item.key, h);
      h.promise
        .then(async ({ storagePath, mimeType }) => {
          patch(item.key, { state: "saving", progress: 100 });
          const r = await registerVideoAsset({
            projectId,
            storagePath,
            filename: item.file.name,
            sizeBytes: item.file.size,
            mimeType,
          });
          if (!r.ok) throw new RegisterError(r.error);
          patch(item.key, { state: "done" });
          router.refresh();
        })
        .catch((err) => {
          started.current.delete(item.key); // allow Retry
          patch(item.key, {
            state: "error",
            error: err instanceof RegisterError ? err.message : friendlyUploadError(err),
          });
        })
        .finally(() => handles.current.delete(item.key));
    }
  }, [items, clientId, projectId, router]);

  // Warn before closing the tab mid-upload (uploads run in this browser tab).
  const busy = items.some((i) => i.state === "waiting" || i.state === "uploading" || i.state === "saving");
  useEffect(() => {
    if (!busy) return;
    const onLeave = (e: BeforeUnloadEvent) => {
      e.preventDefault();
    };
    window.addEventListener("beforeunload", onLeave);
    return () => window.removeEventListener("beforeunload", onLeave);
  }, [busy]);

  const visible = items.filter((i) => i.state !== "done");

  return (
    <div className="space-y-3">
      <DropZone onFiles={add} compact={items.length > 0} />
      {rejected.length > 0 && (
        <ul className="space-y-1 text-sm text-rose-700">
          {rejected.map((r) => (
            <li key={r}>{r}</li>
          ))}
        </ul>
      )}
      {visible.length > 0 && (
        <ul className="space-y-2">
          {visible.map((i) => (
            <li key={i.key} className="rounded-xl border border-zinc-200 bg-white px-4 py-3 text-sm">
              <div className="flex items-center justify-between gap-3">
                <span className="truncate font-medium">{i.file.name}</span>
                <span className="flex shrink-0 items-center gap-3 text-xs text-zinc-500">
                  {formatBytes(i.file.size)}
                  {i.state === "error" ? (
                    <>
                      <button className="font-medium text-zinc-900 underline" onClick={() => patch(i.key, { state: "waiting", progress: 0, error: undefined })}>
                        Retry
                      </button>
                      <button className="hover:text-rose-600" onClick={() => setItems((c) => c.filter((x) => x.key !== i.key))}>
                        Dismiss
                      </button>
                    </>
                  ) : i.state !== "saving" ? (
                    <button
                      className="hover:text-rose-600"
                      onClick={() => {
                        handles.current.get(i.key)?.abort();
                        setItems((c) => c.filter((x) => x.key !== i.key));
                      }}
                    >
                      Cancel
                    </button>
                  ) : null}
                </span>
              </div>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-zinc-100">
                <div
                  className={`h-full rounded-full transition-all ${i.state === "error" ? "bg-rose-400" : "bg-zinc-900"}`}
                  style={{ width: `${i.progress}%` }}
                />
              </div>
              <div className="mt-1 text-xs text-zinc-500">
                {i.state === "waiting" && "Waiting…"}
                {i.state === "uploading" && `Uploading ${i.progress}%`}
                {i.state === "saving" && "Saving…"}
                {i.state === "error" && <span className="text-rose-700">{i.error}</span>}
              </div>
            </li>
          ))}
          {busy && <li className="text-xs text-zinc-500">Keep this tab open until uploads finish. Processing carries on after that, even if you leave.</li>}
        </ul>
      )}
    </div>
  );
}
