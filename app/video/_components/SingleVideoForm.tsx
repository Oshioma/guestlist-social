"use client";

import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { formatBytes } from "@/lib/video/types";
import { createSingleVideo } from "../actions";
import { validateVideoFile } from "../lib/uploadVideo";
import { DropZone } from "./ProjectForm";
import { setPendingUploads } from "./pendingUploads";
import { useDraft } from "./useDraft";

type ClientOpt = { id: number; name: string };
type Saved = { clientId: number | null; name: string };

const field =
  "w-full rounded-xl border border-zinc-300 bg-white px-3 py-2.5 text-base outline-none transition focus:border-zinc-900 focus:ring-2 focus:ring-zinc-900/10";

// Make one video: a client, a name and the footage. The client is picked
// for you when you only have one. What you type survives a refresh; the
// chosen files can't be kept by the browser, so they're picked again.
export default function SingleVideoForm({ clients, initialClientId }: { clients: ClientOpt[]; initialClientId: number | null }) {
  const router = useRouter();
  const only = clients.length === 1 ? clients[0].id : null;
  const saved: Saved = { clientId: initialClientId ?? only, name: "" };
  const draft = useDraft<Saved>("video:new-single", saved);
  const form = draft.value;
  const clientId = form.clientId && clients.some((c) => c.id === form.clientId) ? form.clientId : only;
  const [files, setFiles] = useState<File[]>([]);
  const [fileErrors, setFileErrors] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const totalBytes = useMemo(() => files.reduce((s, f) => s + f.size, 0), [files]);

  function addFiles(list: FileList) {
    const ok: File[] = [];
    const bad: string[] = [];
    for (const f of Array.from(list)) {
      const err = validateVideoFile(f);
      if (err) bad.push(`${f.name}: ${err}`);
      else ok.push(f);
    }
    setFiles((cur) => [...cur, ...ok.filter((f) => !cur.some((c) => c.name === f.name && c.size === f.size))]);
    setFileErrors(bad);
  }

  const missing = !clientId ? "Pick a client" : !form.name.trim() ? "Name the video" : files.length === 0 ? "Add your footage" : null;

  function submit() {
    if (missing || !clientId) return setError(missing);
    setError(null);
    start(async () => {
      const r = await createSingleVideo({ clientId, name: form.name });
      if (!r.ok) return setError(r.error);
      draft.clear();
      setPendingUploads(r.id, files);
      router.push(`/video/projects/${r.id}`);
    });
  }

  return (
    <form
      className="space-y-5 rounded-2xl border border-zinc-200 bg-white p-6 shadow-sm"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {draft.restored && <p className="text-base text-sky-800">We restored what you were typing.</p>}

      {clients.length === 0 ? (
        <p className="rounded-xl bg-amber-50 px-4 py-3 text-base text-amber-800">
          You don&apos;t have any clients yet, so there&apos;s nothing to make a video for.
        </p>
      ) : only ? (
        <p className="text-base text-zinc-600">
          For <span className="font-semibold text-zinc-900">{clients[0].name}</span>
        </p>
      ) : (
        <label className="block space-y-1.5">
          <span className="text-base font-medium">Client</span>
          <select
            className={field}
            value={clientId ?? ""}
            onChange={(e) => draft.set({ ...form, clientId: e.target.value ? Number(e.target.value) : null })}
          >
            <option value="">Choose a client…</option>
            {clients.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
      )}

      <label className="block space-y-1.5">
        <span className="text-base font-medium">Video name</span>
        <input
          className={field}
          placeholder="e.g. Friday night highlights"
          value={form.name}
          maxLength={140}
          onChange={(e) => draft.set({ ...form, name: e.target.value })}
        />
      </label>

      <div className="space-y-2">
        <span className="block text-base font-medium">Footage</span>
        <DropZone onFiles={addFiles} compact={files.length > 0} />
        {fileErrors.map((e) => (
          <p key={e} className="text-sm text-rose-700">
            {e}
          </p>
        ))}
        {files.length > 0 && (
          <ul className="divide-y divide-zinc-100 rounded-xl border border-zinc-200">
            {files.map((f) => (
              <li key={f.name + f.size} className="flex items-center justify-between gap-3 px-3 py-2 text-base">
                <span className="truncate">{f.name}</span>
                <span className="flex shrink-0 items-center gap-3 text-sm text-zinc-500">
                  {formatBytes(f.size)}
                  <button
                    type="button"
                    className="text-zinc-500 underline hover:text-zinc-900"
                    onClick={() => setFiles((cur) => cur.filter((x) => x !== f))}
                  >
                    Remove
                  </button>
                </span>
              </li>
            ))}
          </ul>
        )}
        {files.length > 0 && (
          <p className="text-sm text-zinc-500">
            {files.length} file{files.length === 1 ? "" : "s"} · {formatBytes(totalBytes)}
          </p>
        )}
      </div>

      {error && <p className="rounded-xl bg-rose-50 px-4 py-2 text-base text-rose-700">{error}</p>}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-zinc-500">The AI plans one video from your footage. You check the plan, then it&apos;s made.</p>
        <button
          type="submit"
          className="rounded-xl bg-zinc-900 px-5 py-2.5 text-base font-semibold text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
          disabled={Boolean(missing) || pending}
        >
          {pending ? "Starting…" : files.length ? `Upload ${files.length} file${files.length === 1 ? "" : "s"}` : "Upload"}
        </button>
      </div>
    </form>
  );
}
