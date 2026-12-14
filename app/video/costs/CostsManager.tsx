"use client";

import { useState, useTransition } from "react";
import { formatUsd, type CostRate, type FixedCost } from "@/lib/video/costs";
import { Card } from "../_components/ui";
import { useDraft } from "../_components/useDraft";
import { deleteFixedCost, saveCostRates, saveFixedCost, stopFixedCost } from "./actions";

const input =
  "w-full rounded-xl border border-zinc-300 bg-white px-3 py-2 text-base outline-none focus:border-zinc-900 focus:ring-2 focus:ring-zinc-900/10 disabled:bg-zinc-50";
const primary =
  "rounded-xl bg-zinc-900 px-4 py-2 text-base font-semibold text-white hover:bg-zinc-700 disabled:opacity-40";
const quiet = "text-base text-zinc-500 underline hover:text-zinc-900 disabled:opacity-40";

const thisMonth = () => `${new Date().toISOString().slice(0, 7)}-01`;

export default function CostsManager({ fixed, rates }: { fixed: FixedCost[]; rates: CostRate[] }) {
  return (
    <>
      <FixedPlans fixed={fixed} />
      <Prices rates={rates} />
    </>
  );
}

type PlanForm = { name: string; monthlyUsd: string; note: string; startedOn: string };

function FixedPlans({ fixed }: { fixed: FixedCost[] }) {
  const [editing, setEditing] = useState<string | null>(null);
  const live = fixed.filter((f) => !f.ended_on);
  const stopped = fixed.filter((f) => f.ended_on);
  const monthly = live.reduce((t, f) => t + f.monthly_usd, 0);

  return (
    <Card className="space-y-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-xl font-semibold">Fixed monthly plans</h2>
        <span className="text-base text-zinc-500">{formatUsd(monthly)} a month</span>
      </div>
      <p className="text-base text-zinc-600">
        Subscriptions that don&apos;t depend on use, such as your Supabase, Vercel or Modal plan. They&apos;re added to
        every month from their start date.
      </p>

      {live.length === 0 && <p className="text-base text-zinc-400">No plans added yet.</p>}
      <ul className="divide-y divide-zinc-100">
        {live.map((f) =>
          editing === f.id ? (
            <li key={f.id} className="py-3">
              <PlanEditor plan={f} onDone={() => setEditing(null)} />
            </li>
          ) : (
            <PlanRow key={f.id} plan={f} onEdit={() => setEditing(f.id)} />
          )
        )}
      </ul>

      <div className="rounded-xl border border-dashed border-zinc-300 p-4">
        <p className="mb-3 text-base font-medium">Add a plan</p>
        <PlanEditor plan={null} onDone={() => undefined} />
      </div>

      {stopped.length > 0 && (
        <details className="text-base">
          <summary className="cursor-pointer text-zinc-500">Stopped plans ({stopped.length})</summary>
          <ul className="mt-2 divide-y divide-zinc-100">
            {stopped.map((f) => (
              <PlanRow key={f.id} plan={f} onEdit={null} />
            ))}
          </ul>
        </details>
      )}
    </Card>
  );
}

function PlanRow({ plan: f, onEdit }: { plan: FixedCost; onEdit: (() => void) | null }) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const run = (fn: () => Promise<{ ok: boolean; error?: string }>) =>
    start(async () => {
      setError(null);
      const r = await fn();
      if (!r.ok) setError(r.error ?? "Something went wrong");
    });
  const since = new Date(`${f.started_on}T00:00:00Z`).toLocaleDateString("en-GB", { month: "short", year: "numeric", timeZone: "UTC" });
  const until = f.ended_on
    ? new Date(`${f.ended_on}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" })
    : null;
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-1 py-3">
      <div className="min-w-0 flex-1">
        <p className="text-base font-medium">{f.name}</p>
        <p className="text-sm text-zinc-500">
          Since {since}
          {until ? ` · stopped ${until}` : ""}
          {f.note ? ` · ${f.note}` : ""}
        </p>
      </div>
      <span className="text-base font-semibold tabular-nums">{formatUsd(f.monthly_usd)}</span>
      <div className="flex items-center gap-3">
        {onEdit && (
          <button className={quiet} disabled={pending} onClick={onEdit}>
            Edit
          </button>
        )}
        <button className={quiet} disabled={pending} onClick={() => run(() => stopFixedCost(f.id, !f.ended_on))}>
          {f.ended_on ? "Restart" : "Stop"}
        </button>
        <button
          className="text-base text-zinc-400 hover:text-rose-600 disabled:opacity-40"
          disabled={pending}
          onClick={() => {
            if (confirm(`Delete "${f.name}" from every month? Use Stop instead if you've just cancelled it.`)) {
              run(() => deleteFixedCost(f.id));
            }
          }}
        >
          Delete
        </button>
      </div>
      {error && <p className="w-full text-sm text-rose-700">{error}</p>}
    </li>
  );
}

// Add or edit a plan. Typed-but-unsaved details survive a refresh.
function PlanEditor({ plan, onDone }: { plan: FixedCost | null; onDone: () => void }) {
  const saved: PlanForm = plan
    ? { name: plan.name, monthlyUsd: String(plan.monthly_usd), note: plan.note, startedOn: plan.started_on }
    : { name: "", monthlyUsd: "", note: "", startedOn: thisMonth() };
  const draft = useDraft<PlanForm>(`video-fixed-cost:${plan?.id ?? "new"}`, saved);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const f = draft.value;
  const set = (k: keyof PlanForm, v: string) => draft.set({ ...f, [k]: v });

  return (
    <div className="space-y-3">
      {draft.restored && <p className="text-sm text-amber-700">Restored what you were typing.</p>}
      <div className="grid gap-3 sm:grid-cols-[2fr_1fr_1fr]">
        <label className="space-y-1">
          <span className="text-sm text-zinc-500">Name</span>
          <input className={input} value={f.name} maxLength={80} placeholder="e.g. Supabase Pro" disabled={pending}
            onChange={(e) => set("name", e.target.value)} />
        </label>
        <label className="space-y-1">
          <span className="text-sm text-zinc-500">$ a month</span>
          <input className={input} value={f.monthlyUsd} inputMode="decimal" placeholder="25" disabled={pending}
            onChange={(e) => set("monthlyUsd", e.target.value.replace(/[^0-9.]/g, ""))} />
        </label>
        <label className="space-y-1">
          <span className="text-sm text-zinc-500">Since</span>
          <input className={input} type="date" value={f.startedOn} disabled={pending}
            onChange={(e) => set("startedOn", e.target.value)} />
        </label>
      </div>
      <label className="block space-y-1">
        <span className="text-sm text-zinc-500">Note (optional)</span>
        <input className={input} value={f.note} maxLength={300} placeholder="What it's for" disabled={pending}
          onChange={(e) => set("note", e.target.value)} />
      </label>
      {error && <p className="text-sm text-rose-700">{error}</p>}
      <div className="flex items-center gap-3">
        <button
          className={primary}
          disabled={pending || !f.name.trim() || f.monthlyUsd === ""}
          onClick={() =>
            start(async () => {
              setError(null);
              const r = await saveFixedCost({
                id: plan?.id ?? null,
                name: f.name,
                monthlyUsd: f.monthlyUsd,
                note: f.note,
                startedOn: f.startedOn,
              });
              if (!r.ok) setError(r.error);
              else {
                draft.clear();
                onDone();
              }
            })
          }
        >
          {pending ? "Saving…" : plan ? "Save" : "Add plan"}
        </button>
        {(plan || draft.dirty) && (
          <button className={quiet} disabled={pending} onClick={() => { draft.clear(); onDone(); }}>
            Cancel
          </button>
        )}
      </div>
    </div>
  );
}

// The prices used to turn usage into dollars. Unsaved edits survive a refresh.
function Prices({ rates }: { rates: CostRate[] }) {
  const saved = Object.fromEntries(rates.map((r) => [r.key, String(r.usd)])) as Record<string, string>;
  const draft = useDraft<Record<string, string>>("video-cost-rates", saved);
  const [pending, start] = useTransition();
  const [note, setNote] = useState<string | null>(null);
  const changed = rates.filter((r) => (draft.value[r.key] ?? saved[r.key]) !== saved[r.key]);

  return (
    <Card className="space-y-4">
      <details open={draft.dirty || undefined}>
        <summary className="cursor-pointer text-xl font-semibold">Prices used</summary>
        <p className="mt-2 text-base text-zinc-600">
          List prices as of December 2026. Change any of them to match your actual bills; every month is recalculated.
        </p>
        {draft.restored && <p className="mt-2 text-sm text-amber-700">Restored your unsaved prices.</p>}
        <ul className="mt-3 divide-y divide-zinc-100">
          {rates.map((r) => (
            <li key={r.key} className="flex flex-wrap items-center gap-3 py-2.5">
              <span className="min-w-48 flex-1 text-base">{r.label}</span>
              <span className="flex items-center gap-2">
                <span className="text-base text-zinc-400">$</span>
                <input
                  className={`${input} w-28 text-right tabular-nums`}
                  value={draft.value[r.key] ?? saved[r.key]}
                  inputMode="decimal"
                  disabled={pending}
                  aria-label={`${r.label} price`}
                  onChange={(e) => draft.set({ ...draft.value, [r.key]: e.target.value.replace(/[^0-9.]/g, "") })}
                />
              </span>
              <span className="w-40 text-sm text-zinc-500">{r.unit}</span>
            </li>
          ))}
        </ul>
        <div className="mt-3 flex items-center gap-3">
          <button
            className={primary}
            disabled={pending || changed.length === 0}
            onClick={() =>
              start(async () => {
                setNote(null);
                const r = await saveCostRates(changed.map((c) => ({ key: c.key, usd: draft.value[c.key] || "0" })));
                if (!r.ok) setNote(r.error);
                else draft.clear();
              })
            }
          >
            {pending ? "Saving…" : `Save prices${changed.length ? ` (${changed.length})` : ""}`}
          </button>
          {draft.dirty && (
            <button className={quiet} disabled={pending} onClick={draft.clear}>
              Undo changes
            </button>
          )}
          {note && <span className="text-sm text-rose-700">{note}</span>}
        </div>
      </details>
    </Card>
  );
}
