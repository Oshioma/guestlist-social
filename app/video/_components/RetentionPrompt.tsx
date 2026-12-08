"use client";

import { useState, useTransition } from "react";
import { getOriginalDownloadLinks, keepOriginalsLonger } from "../actions";
import { formatBytes } from "@/lib/video/types";
import type { ExpiringAsset } from "@/lib/video/server";
import { secondaryBtn } from "./ui";

// 90-day retention: before an original is deleted, prompt to back it up (or
// keep it another 90 days). Proxies, analysis and finished reels are kept.
export default function RetentionPrompt({ assets }: { assets: ExpiringAsset[] }) {
  const [open, setOpen] = useState(false);
  const [links, setLinks] = useState<{ id: string; filename: string; url: string }[] | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const ids = assets.map((a) => a.id);
  const first = new Date(assets[0].retain_until);
  const total = assets.reduce((s, a) => s + Number(a.size_bytes), 0);

  return (
    <div className="rounded-2xl border border-amber-200 bg-amber-50 p-5">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <div className="font-semibold text-amber-900">
            Back up your original footage — {assets.length} file{assets.length === 1 ? "" : "s"} ({formatBytes(total)})
            will be deleted from{" "}
            {first.toLocaleDateString("en-GB", { day: "numeric", month: "long" })}
          </div>
          <p className="mt-1 text-sm text-amber-800">
            Originals are kept for 90 days. Your finished reels and previews stay.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            className={secondaryBtn}
            disabled={pending}
            onClick={() =>
              start(async () => {
                const r = await getOriginalDownloadLinks(ids);
                if (r.ok) {
                  setLinks(r.links);
                  setOpen(true);
                } else setMsg(r.error);
              })
            }
          >
            Download backup
          </button>
          <button
            className={secondaryBtn}
            disabled={pending}
            onClick={() =>
              start(async () => {
                const r = await keepOriginalsLonger(ids);
                setMsg(r.ok ? "Kept for another 90 days." : r.error);
              })
            }
          >
            Keep 90 more days
          </button>
        </div>
      </div>
      {msg && <p className="mt-3 text-sm text-amber-900">{msg}</p>}
      {open && links && (
        <ul className="mt-4 space-y-1 text-sm">
          {links.map((l) => (
            <li key={l.id}>
              <a className="text-amber-900 underline" href={l.url} download={l.filename}>
                {l.filename}
              </a>
            </li>
          ))}
          <li className="pt-1 text-xs text-amber-700">Links work for 1 hour.</li>
        </ul>
      )}
    </div>
  );
}
