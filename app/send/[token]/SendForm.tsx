"use client";

import Script from "next/script";
import { useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { PUBLIC_MAX_BYTES, PUBLIC_MAX_FILES, formatBytes } from "@/lib/video/types";
import { startSignedVideoUpload, validateVideoFile } from "../../video/lib/uploadVideo";
import { DropZone } from "../../video/_components/ProjectForm";
import { useDraft } from "../../video/_components/useDraft";
import { finishLinkFile, startLinkUpload } from "../actions";

type Progress = Record<string, number>;

// Name + footage, then a direct, resumable upload to storage with a one-off
// signed token per file. The video name survives a refresh; files can't be
// kept by the browser, so they're picked again.
export default function SendForm({ token, renderedAt, siteKey }: { token: string; renderedAt: number; siteKey: string | null }) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const draft = useDraft<{ name: string }>(`video:send:${token}`, { name: "" });
  const [files, setFiles] = useState<File[]>([]);
  const [fileErrors, setFileErrors] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<Progress>({});
  const [resultToken, setResultToken] = useState<string | null>(null);
  const [paths, setPaths] = useState<string[]>([]);
  const total = useMemo(() => files.reduce((s, f) => s + f.size, 0), [files]);

  function addFiles(list: FileList) {
    const ok: File[] = [];
    const bad: string[] = [];
    for (const f of Array.from(list)) {
      const err = validateVideoFile(f);
      if (err) bad.push(`${f.name}: ${err}`);
      else ok.push(f);
    }
    setFiles((cur) => {
      const next = [...cur, ...ok.filter((f) => !cur.some((c) => c.name === f.name && c.size === f.size))];
      if (next.length > PUBLIC_MAX_FILES) bad.push(`You can send up to ${PUBLIC_MAX_FILES} files at a time.`);
      return next.slice(0, PUBLIC_MAX_FILES);
    });
    setFileErrors(bad);
  }

  const missing = !draft.value.name.trim()
    ? "Name your video"
    : files.length === 0
      ? "Add your footage"
      : total > PUBLIC_MAX_BYTES
        ? `That's more than ${formatBytes(PUBLIC_MAX_BYTES)} in total. Remove some clips.`
        : null;

  async function submit() {
    if (missing) return setError(missing);
    setError(null);
    setBusy(true);
    try {
      const fd = formRef.current ? new FormData(formRef.current) : null;
      const r = await startLinkUpload({
        token,
        name: draft.value.name,
        files: files.map((f) => ({ name: f.name, size: f.size })),
        captcha: (fd?.get("cf-turnstile-response") as string | null) ?? null,
        company: (fd?.get("company") as string | null) ?? "",
        renderedAt,
      });
      if (!r.ok) {
        setError(r.error);
        // A Turnstile token is single-use: get a fresh one for the next try.
        (window as unknown as { turnstile?: { reset: () => void } }).turnstile?.reset();
        return;
      }
      setResultToken(r.resultToken);
      setPaths(r.uploads.map((u) => u.path));
      // Two at a time: quick on a good connection, gentle on a phone.
      const token2 = r.resultToken;
      const queue = files.map((f, i) => ({ file: f, up: r.uploads[i] }));
      const failed: string[] = [];
      async function worker() {
        for (let item = queue.shift(); item; item = queue.shift()) {
          const { file, up } = item;
          try {
            await startSignedVideoUpload(file, up.path, up.signature, up.mimeType, (p) =>
              setProgress((cur) => ({ ...cur, [up.path]: p }))
            ).promise;
            const done = await finishLinkFile({ resultToken: token2, path: up.path });
            if (!done.ok) failed.push(`${file.name}: ${done.error}`);
          } catch {
            failed.push(`${file.name}: the upload stopped. Check your connection and try again.`);
          }
        }
      }
      await Promise.all([worker(), worker()]);
      if (failed.length === files.length) {
        setError(failed.join(" "));
        setResultToken(null); // let them try again
        setPaths([]);
        return;
      }
      draft.clear();
      if (failed.length) setFileErrors(failed);
      router.push(`/watch/${r.resultToken}`);
    } finally {
      setBusy(false);
    }
  }

  const field =
    "w-full rounded-xl border border-zinc-300 bg-white px-4 py-3 text-lg outline-none transition focus:border-zinc-900 focus:ring-2 focus:ring-zinc-900/10";

  return (
    <form
      ref={formRef}
      className="space-y-6 rounded-2xl border border-zinc-200 bg-white p-6 shadow-sm"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      {draft.restored && <p className="text-base text-sky-800">We kept the name you typed.</p>}
      <label className="block space-y-2">
        <span className="text-lg font-medium">Video name</span>
        <input
          className={field}
          placeholder="e.g. Saturday night highlights"
          value={draft.value.name}
          maxLength={140}
          disabled={busy}
          onChange={(e) => draft.set({ name: e.target.value })}
        />
      </label>

      {/* Honeypot: hidden from people, filled by naive bots. */}
      <input
        type="text"
        name="company"
        tabIndex={-1}
        autoComplete="off"
        aria-hidden="true"
        className="absolute -left-[9999px] h-px w-px opacity-0"
      />

      <div className="space-y-2">
        <span className="block text-lg font-medium">Footage</span>
        {!busy && <DropZone onFiles={addFiles} compact={files.length > 0} />}
        <p className="text-base text-zinc-500">
          Up to {PUBLIC_MAX_FILES} clips, {formatBytes(PUBLIC_MAX_BYTES)} in total. MP4, MOV or WebM.
        </p>
        {fileErrors.map((e) => (
          <p key={e} className="text-base text-rose-700">
            {e}
          </p>
        ))}
        {files.length > 0 && (
          <ul className="divide-y divide-zinc-100 rounded-xl border border-zinc-200">
            {files.map((f, i) => {
              const pct = paths[i] ? progress[paths[i]] ?? 0 : null;
              return (
                <li key={f.name + f.size} className="space-y-1 px-4 py-3 text-base">
                  <div className="flex items-center justify-between gap-3">
                    <span className="truncate">{f.name}</span>
                    <span className="flex shrink-0 items-center gap-3 text-sm text-zinc-500">
                      {pct !== null ? `${pct}%` : formatBytes(f.size)}
                      {!busy && !resultToken && (
                        <button
                          type="button"
                          className="underline hover:text-zinc-900"
                          onClick={() => setFiles((cur) => cur.filter((x) => x !== f))}
                        >
                          Remove
                        </button>
                      )}
                    </span>
                  </div>
                  {pct !== null && (
                    <div className="h-2 overflow-hidden rounded-full bg-zinc-100">
                      <div className="h-full bg-zinc-900 transition-all" style={{ width: `${pct}%` }} />
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {files.length > 0 && (
          <p className="text-base text-zinc-500">
            {files.length} file{files.length === 1 ? "" : "s"} · {formatBytes(total)}
          </p>
        )}
      </div>

      {siteKey && (
        <>
          <div className="cf-turnstile" data-sitekey={siteKey} />
          <Script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer />
        </>
      )}

      {resultToken && busy && (
        <p className="rounded-xl bg-sky-50 px-4 py-3 text-base text-sky-900">
          Uploading. Keep this page open. Your video&apos;s page is{" "}
          <a className="font-medium underline" href={`/watch/${resultToken}`} target="_blank" rel="noreferrer">
            here
          </a>{" "}
          (bookmark it to check back later).
        </p>
      )}
      {error && <p className="rounded-xl bg-rose-50 px-4 py-3 text-base text-rose-700">{error}</p>}

      <button
        type="submit"
        className="w-full rounded-xl bg-zinc-900 px-5 py-3.5 text-lg font-semibold text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
        disabled={Boolean(missing) || busy || Boolean(resultToken)}
      >
        {busy ? "Uploading…" : "Send footage"}
      </button>
    </form>
  );
}
