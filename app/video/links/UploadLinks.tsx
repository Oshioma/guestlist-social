"use client";

import { useEffect, useState, useTransition } from "react";
import { PUBLIC_MAX_BYTES, PUBLIC_MAX_FILES, formatBytes } from "@/lib/video/types";
import type { UploadLinkRow } from "@/lib/video/server";
import { createUploadLink, setUploadLinkActive } from "../actions";
import { useDraft } from "../_components/useDraft";

type ClientOpt = { id: number; name: string };

export default function UploadLinks({ links, clients }: { links: UploadLinkRow[]; clients: ClientOpt[] }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const [origin, setOrigin] = useState("");
  const only = clients.length === 1 ? clients[0].id : null;
  const draft = useDraft<{ clientId: number | null; label: string }>("video:new-upload-link", { clientId: only, label: "" });
  const clientId = draft.value.clientId ?? only;

  useEffect(() => setOrigin(window.location.origin), []);
  const url = (token: string) => `${origin}/send/${token}`;

  function create() {
    if (!clientId) return setError("Pick a client");
    setError(null);
    start(async () => {
      const r = await createUploadLink({ clientId, label: draft.value.label });
      if (!r.ok) return setError(r.error);
      draft.clear();
      void copy(r.token);
    });
  }

  async function copy(token: string) {
    try {
      await navigator.clipboard.writeText(url(token));
      setCopied(token);
      setTimeout(() => setCopied((c) => (c === token ? null : c)), 2500);
    } catch {
      setCopied(null);
    }
  }

  const field =
    "w-full rounded-xl border border-zinc-300 bg-white px-3 py-2.5 text-base outline-none focus:border-zinc-900 focus:ring-2 focus:ring-zinc-900/10";

  return (
    <div className="space-y-6">
      <div className="space-y-4 rounded-2xl border border-zinc-200 bg-white p-5">
        <h2 className="text-lg font-semibold">New upload link</h2>
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block space-y-1.5">
            <span className="text-base font-medium">Client</span>
            <select
              className={field}
              value={clientId ?? ""}
              onChange={(e) => draft.set({ ...draft.value, clientId: e.target.value ? Number(e.target.value) : null })}
            >
              <option value="">Choose a client…</option>
              {clients.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block space-y-1.5">
            <span className="text-base font-medium">Label (optional, shown on the upload page)</span>
            <input
              className={field}
              placeholder="e.g. New Year's Eve party"
              maxLength={120}
              value={draft.value.label}
              onChange={(e) => draft.set({ ...draft.value, label: e.target.value })}
            />
          </label>
        </div>
        <p className="text-sm text-zinc-500">
          Each upload: up to {PUBLIC_MAX_FILES} clips, {formatBytes(PUBLIC_MAX_BYTES)} in total. Up to 20 uploads a day per link.
        </p>
        {error && <p className="rounded-lg bg-rose-50 px-3 py-2 text-base text-rose-700">{error}</p>}
        <button
          className="rounded-xl bg-zinc-900 px-4 py-2.5 text-base font-semibold text-white hover:bg-zinc-700 disabled:opacity-40"
          disabled={pending || !clientId}
          onClick={create}
        >
          {pending ? "Creating…" : "Create link & copy it"}
        </button>
      </div>

      {links.length === 0 ? (
        <p className="text-base text-zinc-500">No upload links yet.</p>
      ) : (
        <ul className="space-y-3">
          {links.map((l) => (
            <li key={l.id} className={`rounded-2xl border border-zinc-200 bg-white p-4 ${l.active ? "" : "opacity-60"}`}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-base font-semibold">
                    {l.client_name}
                    {l.label ? ` · ${l.label}` : ""}
                  </div>
                  <div className="mt-1 truncate font-mono text-sm text-zinc-500">{url(l.token)}</div>
                  <div className="mt-1 text-sm text-zinc-500">
                    {l.active ? "On" : "Switched off"} · {l.uploads} upload{l.uploads === 1 ? "" : "s"}
                    {l.uploads_today ? ` (${l.uploads_today} today, limit ${l.daily_limit})` : ""}
                  </div>
                </div>
                <div className="flex shrink-0 gap-2">
                  {l.active && (
                    <button
                      className="rounded-lg border border-zinc-300 px-3 py-1.5 text-base hover:border-zinc-500"
                      onClick={() => void copy(l.token)}
                    >
                      {copied === l.token ? "Copied ✓" : "Copy link"}
                    </button>
                  )}
                  <button
                    className="rounded-lg border border-zinc-300 px-3 py-1.5 text-base hover:border-zinc-500 disabled:opacity-40"
                    disabled={pending}
                    onClick={() =>
                      start(async () => {
                        const r = await setUploadLinkActive(l.id, !l.active);
                        if (!r.ok) setError(r.error);
                      })
                    }
                  >
                    {l.active ? "Switch off" : "Switch on"}
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
