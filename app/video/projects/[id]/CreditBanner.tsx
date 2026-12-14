"use client";

import { useState, useTransition } from "react";
import { retryFailedAnalyses } from "../../actions";

// Shown when Gemini (footage analysis) has run out of credit: says plainly
// what happened, what to do, and retries every stuck clip in one click.
export default function CreditBanner({ projectId, count }: { projectId: string; count: number }) {
  const [pending, start] = useTransition();
  const [note, setNote] = useState<string | null>(null);
  if (count === 0) return null;
  return (
    <div className="space-y-2 rounded-2xl border border-amber-300 bg-amber-50 px-5 py-4 text-amber-950" role="alert">
      <p className="text-lg font-semibold">Gemini has run out of credit</p>
      <p className="text-base">
        {count} clip{count === 1 ? "" : "s"} couldn&apos;t be analysed because the Gemini API key used for footage
        analysis has used up its quota. Nothing is lost: the clips are uploaded and ready.
      </p>
      <ol className="list-decimal space-y-1 pl-5 text-base">
        <li>
          Open{" "}
          <a href="https://aistudio.google.com/apikey" target="_blank" rel="noreferrer" className="font-medium underline">
            Google AI Studio → API keys
          </a>{" "}
          and set up billing (or raise the limit) for the key the video editor uses.
        </li>
        <li>Come back and press Retry all.</li>
      </ol>
      <div className="flex flex-wrap items-center gap-3 pt-1">
        <button
          className="rounded-xl bg-amber-900 px-4 py-2 text-base font-medium text-white hover:bg-amber-800 disabled:opacity-50"
          disabled={pending}
          onClick={() =>
            start(async () => {
              setNote(null);
              const r = await retryFailedAnalyses(projectId);
              setNote(r.ok ? `Retrying ${r.count} clip${r.count === 1 ? "" : "s"}…` : r.error);
            })
          }
        >
          {pending ? "Retrying…" : "Retry all"}
        </button>
        {note && <span className="text-base">{note}</span>}
      </div>
    </div>
  );
}
