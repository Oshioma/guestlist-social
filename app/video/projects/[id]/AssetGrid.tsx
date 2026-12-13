"use client";

import { useState, useTransition } from "react";
import { formatBytes, formatDuration, friendlyJobError } from "@/lib/video/types";
import type { AssetWithUrls, JobRow } from "@/lib/video/server";
import { removeVideoAsset, retryAnalysis, retryVideoAsset, rotateAsset } from "../../actions";
import TurnedVideo from "../../_components/TurnedVideo";
import { Pill } from "../../_components/ui";

export default function AssetGrid({
  assets,
  jobs,
  failedJobs = [],
}: {
  assets: AssetWithUrls[];
  jobs: JobRow[];
  failedJobs?: JobRow[];
}) {
  const [preview, setPreview] = useState<AssetWithUrls | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const jobByAsset = new Map(jobs.map((j) => [j.asset_id, j]));
  const failedAnalysis = new Map(
    failedJobs.filter((j) => j.kind === "analyse").map((j) => [j.asset_id, j])
  );

  if (assets.length === 0) return null;

  return (
    <>
      {error && <p className="mb-3 rounded-xl bg-rose-50 px-4 py-2 text-sm text-rose-700">{error}</p>}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
        {assets.map((a) => {
          const job = jobByAsset.get(a.id);
          const analysisFailed = !job && !a.analysed_at && failedAnalysis.get(a.id);
          return (
            <div key={a.id} className="group overflow-hidden rounded-xl border border-zinc-200 bg-white">
              <button
                type="button"
                className="relative block aspect-video w-full bg-zinc-100"
                onClick={() => a.preview_url && setPreview(a)}
                disabled={!a.preview_url}
                aria-label={`Preview ${a.original_filename}`}
              >
                {a.thumbnail_url ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={a.thumbnail_url} alt="" className="h-full w-full object-cover" />
                ) : (
                  <span className="absolute inset-0 flex items-center justify-center text-xs text-zinc-400">
                    {a.status === "failed" ? "Couldn't read this video" : "Preparing preview…"}
                  </span>
                )}
                {a.duration_s != null && (
                  <span className="absolute bottom-1.5 right-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[11px] font-medium text-white">
                    {formatDuration(a.duration_s)}
                  </span>
                )}
                {a.preview_url && (
                  <span className="absolute inset-0 flex items-center justify-center bg-black/0 text-2xl text-white opacity-0 transition group-hover:bg-black/30 group-hover:opacity-100">
                    ▶
                  </span>
                )}
              </button>
              <div className="space-y-1.5 p-3">
                <div className="truncate text-sm font-medium" title={a.original_filename}>
                  {a.original_filename}
                </div>
                <div className="text-xs text-zinc-500">
                  {a.width && a.height ? `${a.width}×${a.height}` : ""}
                  {a.fps ? ` · ${Math.round(Number(a.fps) * 100) / 100} fps` : ""}
                  {a.width ? " · " : ""}
                  {formatBytes(Number(a.size_bytes))}
                </div>
                <div className="flex items-center justify-between gap-2">
                  <AssetStatus asset={a} job={job} analysisFailed={Boolean(analysisFailed)} />
                  <span className="flex gap-2 text-xs">
                    {analysisFailed && (
                      <button
                        className="font-medium text-zinc-900 underline disabled:opacity-40"
                        disabled={pending}
                        onClick={() =>
                          start(async () => {
                            const r = await retryAnalysis(a.id);
                            if (!r.ok) setError(r.error);
                          })
                        }
                      >
                        Retry
                      </button>
                    )}
                    {a.status === "ready" && (
                      <button
                        className="text-zinc-500 hover:text-zinc-900 disabled:opacity-40"
                        disabled={pending}
                        title="Turn the picture 90° clockwise (for footage filmed with the camera on its side)"
                        onClick={() =>
                          start(async () => {
                            const r = await rotateAsset(a.id);
                            setError(r.ok ? null : r.error);
                          })
                        }
                      >
                        Rotate
                      </button>
                    )}
                    {a.status === "failed" && (
                      <button
                        className="font-medium text-zinc-900 underline disabled:opacity-40"
                        disabled={pending}
                        onClick={() =>
                          start(async () => {
                            const r = await retryVideoAsset(a.id);
                            if (!r.ok) setError(r.error);
                          })
                        }
                      >
                        Retry
                      </button>
                    )}
                    <button
                      className="text-zinc-400 hover:text-rose-600 disabled:opacity-40"
                      disabled={pending}
                      onClick={() => {
                        if (!confirm(`Remove ${a.original_filename}? The original file is deleted.`)) return;
                        start(async () => {
                          const r = await removeVideoAsset(a.id);
                          if (!r.ok) setError(r.error);
                        });
                      }}
                    >
                      Remove
                    </button>
                  </span>
                </div>
                {a.status === "failed" && a.error && <p className="text-xs text-rose-700">{a.error}</p>}
                {analysisFailed && analysisFailed.error && (
                  <p className="text-xs text-rose-700">{friendlyJobError(analysisFailed.error)}</p>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {preview?.preview_url && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-4"
          onClick={() => setPreview(null)}
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-4xl" onClick={(e) => e.stopPropagation()}>
            <TurnedVideo
              rotation={preview.upright_turn}
              src={preview.preview_url}
              controls
              autoPlay
              playsInline
              className="max-h-[80vh] w-full rounded-xl bg-black"
            />
            <div className="mt-2 flex items-center justify-between text-sm text-white">
              <span className="truncate">{preview.original_filename}</span>
              <button className="underline" onClick={() => setPreview(null)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}

function AssetStatus({
  asset,
  job,
  analysisFailed,
}: {
  asset: AssetWithUrls;
  job?: JobRow;
  analysisFailed: boolean;
}) {
  if (asset.status === "failed") return <Pill tone="red">Failed</Pill>;
  if (job?.kind === "analyse") {
    return job.status === "running" ? (
      <Pill tone="blue">Analysing{job.progress ? ` ${job.progress}%` : "…"}</Pill>
    ) : (
      <Pill tone="grey">Waiting to analyse</Pill>
    );
  }
  if (job?.kind === "orient") {
    return job.status === "running" ? <Pill tone="blue">Turning…</Pill> : <Pill tone="grey">Waiting to turn</Pill>;
  }
  if (asset.status === "ready") {
    if (analysisFailed) return <Pill tone="red">Analysis failed</Pill>;
    return asset.analysed_at ? <Pill tone="green">Analysed</Pill> : <Pill tone="green">Ready</Pill>;
  }
  if (job?.status === "running") return <Pill tone="blue">Processing{job.progress ? ` ${job.progress}%` : "…"}</Pill>;
  return <Pill tone="grey">Queued</Pill>;
}
