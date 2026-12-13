"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { clearDraft, readDraft, writeDraft } from "@/lib/draft-storage";
import {
  ASPECTS,
  OBJECTIVES,
  formatBytes,
  type Aspect,
  type ClientVideoSettings,
  type StylePreset,
  hasRecipe,
  type VideoProject,
} from "@/lib/video/types";
import { createVideoProject, updateVideoProject } from "../actions";
import { validateVideoFile } from "../lib/uploadVideo";
import { setPendingUploads } from "./pendingUploads";
import { Card, Chip, inputCls, primaryBtn, secondaryBtn } from "./ui";

type ClientOpt = { id: number; name: string };

type FormState = {
  clientId: number | null;
  name: string;
  objective: string | null;
  brief: string;
  mustHave: string;
  avoid: string;
  keyMessages: string;
  audience: string;
  callToAction: string;
  extraNotes: string;
  reelCount: number | null; // null = AI decides
  reelDurationS: number | null; // null = AI decides
  aspectRatio: Aspect;
  stylePresetId: string | null;
  allowReuse: boolean;
  approvePlanFirst: boolean;
};

const COUNT_OPTIONS: (number | null)[] = [null, 1, 2, 3, 4, 5];
const DURATION_OPTIONS: (number | null)[] = [null, 15, 30, 60, 90];

function fromProject(p: VideoProject): FormState {
  return {
    clientId: p.client_id,
    name: p.name,
    objective: p.objective,
    brief: p.brief,
    mustHave: p.must_have,
    avoid: p.avoid,
    keyMessages: p.key_messages,
    audience: p.audience,
    callToAction: p.call_to_action,
    extraNotes: p.extra_notes,
    reelCount: p.reel_count,
    reelDurationS: p.reel_duration_s,
    aspectRatio: p.aspect_ratio,
    stylePresetId: p.style_preset_id,
    allowReuse: p.allow_reuse,
    approvePlanFirst: p.approve_plan_first,
  };
}

function blank(clientId: number | null): FormState {
  return {
    clientId,
    name: "",
    objective: null,
    brief: "",
    mustHave: "",
    avoid: "",
    keyMessages: "",
    audience: "",
    callToAction: "",
    extraNotes: "",
    reelCount: null,
    reelDurationS: 30,
    aspectRatio: "9:16",
    stylePresetId: null,
    allowReuse: false,
    approvePlanFirst: false,
  };
}

export default function ProjectForm({
  clients,
  presets,
  settingsByClient,
  pillarsByClient,
  project,
  initialClientId,
}: {
  clients: ClientOpt[];
  presets: StylePreset[];
  settingsByClient: Record<number, ClientVideoSettings>;
  pillarsByClient: Record<number, string[]>;
  project?: VideoProject;
  initialClientId?: number | null;
}) {
  const router = useRouter();
  const draftKey = project ? `video:project:${project.id}` : "video:new-project";
  const [form, setForm] = useState<FormState>(() =>
    project ? fromProject(project) : blank(initialClientId ?? null)
  );
  const [restored, setRestored] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [fileErrors, setFileErrors] = useState<string[]>([]);
  const [showMore, setShowMore] = useState(
    Boolean(project && (project.must_have || project.avoid || project.key_messages || project.audience || project.call_to_action || project.extra_notes))
  );
  const [customCount, setCustomCount] = useState(false);
  const [customDuration, setCustomDuration] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const hydrated = useRef(false);

  // Restore a draft after mount (localStorage isn't available during SSR).
  useEffect(() => {
    const d = readDraft<FormState>(draftKey);
    if (d) {
      setForm((f) => ({ ...f, ...d }));
      setRestored(true);
      if (d.mustHave || d.avoid || d.keyMessages || d.audience || d.callToAction || d.extraNotes) setShowMore(true);
      if (d.reelCount != null && !COUNT_OPTIONS.includes(d.reelCount)) setCustomCount(true);
      if (d.reelDurationS != null && !DURATION_OPTIONS.includes(d.reelDurationS)) setCustomDuration(true);
    }
    hydrated.current = true;
  }, [draftKey]);

  // Auto-save every change (debounced). No secrets in this form.
  useEffect(() => {
    if (!hydrated.current) return;
    const t = setTimeout(() => writeDraft(draftKey, form), 400);
    return () => clearTimeout(t);
  }, [form, draftKey]);

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));

  const settings = form.clientId ? settingsByClient[form.clientId] : undefined;
  const pillars = form.clientId ? pillarsByClient[form.clientId] ?? [] : [];
  const clientName = clients.find((c) => c.id === form.clientId)?.name;

  // Picking a client applies their saved video defaults (new projects only).
  function pickClient(id: number | null) {
    setForm((f) => {
      const s = id ? settingsByClient[id] : undefined;
      if (project || !s) return { ...f, clientId: id };
      return {
        ...f,
        clientId: id,
        aspectRatio: s.default_aspect ?? f.aspectRatio,
        reelDurationS: s.default_duration_s ?? f.reelDurationS,
      };
    });
  }

  function addFiles(list: FileList | File[]) {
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

  const canSubmit = Boolean(form.clientId && form.name.trim() && form.brief.trim());
  const totalBytes = useMemo(() => files.reduce((s, f) => s + f.size, 0), [files]);

  function submit() {
    if (!form.clientId) return setError("Pick a client");
    setError(null);
    start(async () => {
      const payload = { ...form, clientId: form.clientId! };
      if (project) {
        const r = await updateVideoProject(project.id, payload);
        if (!r.ok) return setError(r.error);
        clearDraft(draftKey);
        router.push(`/video/projects/${project.id}`);
        return;
      }
      const r = await createVideoProject(payload);
      if (!r.ok) return setError(r.error);
      clearDraft(draftKey);
      setPendingUploads(r.id, files);
      router.push(`/video/projects/${r.id}`);
    });
  }

  return (
    <form
      className="space-y-6"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      {restored && (
        <div className="flex items-center justify-between rounded-xl bg-sky-50 px-4 py-2 text-sm text-sky-800">
          <span>We restored what you were typing.</span>
          <button
            type="button"
            className="underline"
            onClick={() => {
              clearDraft(draftKey);
              setForm(project ? fromProject(project) : blank(initialClientId ?? null));
              setRestored(false);
            }}
          >
            Start fresh
          </button>
        </div>
      )}

      {/* 1 — Client + brief */}
      <Card className="space-y-5">
        <SectionTitle n={1} title="Who is it for, and what do you want?" />
        <div className="grid gap-4 sm:grid-cols-2">
          <label className="block space-y-1.5">
            <span className="text-sm font-medium">Client</span>
            <select
              className={inputCls}
              value={form.clientId ?? ""}
              disabled={Boolean(project)}
              onChange={(e) => pickClient(e.target.value ? Number(e.target.value) : null)}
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
            <span className="text-sm font-medium">Project name</span>
            <input
              className={inputCls}
              placeholder="e.g. November restaurant content"
              value={form.name}
              maxLength={140}
              onChange={(e) => set("name", e.target.value)}
            />
          </label>
        </div>

        {form.clientId && (
          <div className="rounded-xl bg-zinc-50 px-4 py-3 text-sm text-zinc-600">
            <span className="font-medium text-zinc-900">{clientName}&apos;s video style: </span>
            {settings && (settings.tone.length || settings.editing_notes) ? (
              <>
                {settings.tone.join(", ")}
                {settings.tone.length && settings.editing_notes ? " · " : ""}
                <span className="line-clamp-1 inline">{settings.editing_notes}</span>
              </>
            ) : (
              <span>not set yet</span>
            )}
            {pillars.length > 0 && <span> · Pillars: {pillars.join(", ")}</span>}{" "}
            <Link href={`/video/clients/${form.clientId}`} className="whitespace-nowrap underline" target="_blank">
              Edit
            </Link>
          </div>
        )}

        <div className="space-y-1.5">
          <span className="text-sm font-medium">Goal</span>
          <div className="flex flex-wrap gap-2">
            {OBJECTIVES.map((o) => (
              <Chip key={o} active={form.objective === o} onClick={() => set("objective", form.objective === o ? null : o)}>
                {o}
              </Chip>
            ))}
          </div>
        </div>

        <label className="block space-y-1.5">
          <span className="text-sm font-medium">What should the videos show?</span>
          <textarea
            className={`${inputCls} min-h-32`}
            placeholder="e.g. Show off our food — fresh ingredients, preparation and finished dishes. It should feel fresh, natural and made with care. Prioritise close-ups and people enjoying their meals."
            value={form.brief}
            maxLength={5000}
            onChange={(e) => set("brief", e.target.value)}
          />
        </label>

        <button type="button" className="text-sm font-medium text-zinc-600 hover:text-zinc-900" onClick={() => setShowMore((v) => !v)}>
          {showMore ? "− Fewer details" : "+ More details (must-have shots, things to avoid, call to action…)"}
        </button>

        {showMore && (
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Must-have shots" hint="One per line" value={form.mustHave} onChange={(v) => set("mustHave", v)} />
            <Field label="Shots to avoid" hint="One per line" value={form.avoid} onChange={(v) => set("avoid", v)} />
            <Field label="Key messages" value={form.keyMessages} onChange={(v) => set("keyMessages", v)} />
            <Field label="Target audience" value={form.audience} onChange={(v) => set("audience", v)} />
            <label className="block space-y-1.5">
              <span className="text-sm font-medium">Call to action</span>
              <input
                className={inputCls}
                placeholder="e.g. Book now"
                value={form.callToAction}
                maxLength={200}
                onChange={(e) => set("callToAction", e.target.value)}
              />
            </label>
            <Field label="Anything else" value={form.extraNotes} onChange={(v) => set("extraNotes", v)} />
          </div>
        )}
      </Card>

      {/* 2 — Footage (new projects only; more can be added on the project page) */}
      {!project && (
        <Card className="space-y-4">
          <SectionTitle n={2} title="Add your footage" />
          <DropZone onFiles={addFiles} />
          {fileErrors.length > 0 && (
            <ul className="space-y-1 text-sm text-rose-700">
              {fileErrors.map((e) => (
                <li key={e}>{e}</li>
              ))}
            </ul>
          )}
          {files.length > 0 && (
            <ul className="divide-y divide-zinc-100 rounded-xl border border-zinc-200 text-sm">
              {files.map((f, i) => (
                <li key={`${f.name}-${f.size}`} className="flex items-center justify-between px-4 py-2">
                  <span className="truncate">{f.name}</span>
                  <span className="flex items-center gap-3 text-zinc-500">
                    {formatBytes(f.size)}
                    <button type="button" className="text-zinc-400 hover:text-rose-600" onClick={() => setFiles(files.filter((_, j) => j !== i))}>
                      Remove
                    </button>
                  </span>
                </li>
              ))}
              <li className="px-4 py-2 text-xs text-zinc-500">
                {files.length} file{files.length === 1 ? "" : "s"} · {formatBytes(totalBytes)} — uploads start when you create the project
              </li>
            </ul>
          )}
        </Card>
      )}

      {/* 3 — Video settings */}
      <Card className="space-y-5">
        <SectionTitle n={project ? 2 : 3} title="What should we make?" />
        <OptionRow label="How many reels">
          {COUNT_OPTIONS.map((n) => (
            <Chip key={String(n)} active={!customCount && form.reelCount === n} onClick={() => { setCustomCount(false); set("reelCount", n); }}>
              {n == null ? "AI decides" : n}
            </Chip>
          ))}
          <Chip active={customCount} onClick={() => setCustomCount(true)}>Other</Chip>
          {customCount && (
            <input
              type="number"
              min={1}
              max={20}
              className={`${inputCls} w-20`}
              value={form.reelCount ?? ""}
              onChange={(e) => set("reelCount", e.target.value ? Math.max(1, Math.min(20, Number(e.target.value))) : null)}
            />
          )}
        </OptionRow>

        <OptionRow label="Length">
          {DURATION_OPTIONS.map((d) => (
            <Chip key={String(d)} active={!customDuration && form.reelDurationS === d} onClick={() => { setCustomDuration(false); set("reelDurationS", d); }}>
              {d == null ? "AI decides" : `${d}s`}
            </Chip>
          ))}
          <Chip active={customDuration} onClick={() => setCustomDuration(true)}>Other</Chip>
          {customDuration && (
            <span className="flex items-center gap-1 text-sm">
              <input
                type="number"
                min={5}
                max={600}
                className={`${inputCls} w-20`}
                value={form.reelDurationS ?? ""}
                onChange={(e) => set("reelDurationS", e.target.value ? Math.max(5, Math.min(600, Number(e.target.value))) : null)}
              />
              sec
            </span>
          )}
        </OptionRow>

        <OptionRow label="Shape">
          {ASPECTS.map((a) => (
            <Chip key={a} active={form.aspectRatio === a} onClick={() => set("aspectRatio", a)}>
              {a === "9:16" ? "Vertical 9:16" : a === "1:1" ? "Square 1:1" : "Landscape 16:9"}
            </Chip>
          ))}
        </OptionRow>

        <div className="space-y-2">
          <span className="text-sm font-medium">Style</span>
          <p className="text-xs text-zinc-500">Changing the style after reels are planned re-plans them in the new style.</p>
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {presets.map((p) => {
              const active = form.stylePresetId === p.id || (form.stylePresetId == null && p.sort_order === 0 && p.name === "Let AI choose");
              return (
                <button
                  type="button"
                  key={p.id}
                  onClick={() => set("stylePresetId", p.id)}
                  className={`rounded-xl border p-3 text-left transition ${active ? "border-zinc-900 ring-2 ring-zinc-900/10" : "border-zinc-200 hover:border-zinc-400"}`}
                >
                  <div className="flex items-center gap-2 text-sm font-semibold">
                    {p.name}
                    {p.is_trend && <span className="rounded-full bg-fuchsia-50 px-2 py-0.5 text-[10px] font-semibold uppercase text-fuchsia-700">Trend</span>}
                  </div>
                  <div className="mt-0.5 line-clamp-2 text-xs text-zinc-500">{p.description}</div>
                  {hasRecipe(p) && (
                    <div className="mt-1 text-[11px] font-medium text-zinc-700">
                      Writes the hook, on-screen story &amp; post caption
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        <div className="space-y-2 border-t border-zinc-100 pt-4">
          <Toggle
            checked={form.approvePlanFirst}
            onChange={(v) => set("approvePlanFirst", v)}
            label="Let me approve the plan before reels are made"
            hint="Off: reels are made straight away and the plan is shown alongside them."
          />
          <Toggle
            checked={form.allowReuse}
            onChange={(v) => set("allowReuse", v)}
            label="Allow the same shot in more than one reel"
          />
        </div>
      </Card>

      {error && <p className="rounded-xl bg-rose-50 px-4 py-2 text-sm text-rose-700">{error}</p>}

      <div className="flex items-center justify-end gap-3">
        {project && (
          <Link href={`/video/projects/${project.id}`} className={secondaryBtn}>
            Cancel
          </Link>
        )}
        <button type="submit" className={primaryBtn} disabled={!canSubmit || pending}>
          {pending ? "Saving…" : project ? "Save changes" : files.length ? `Create project & upload ${files.length} file${files.length === 1 ? "" : "s"}` : "Create project"}
        </button>
      </div>
      {!canSubmit && (
        <p className="text-right text-xs text-zinc-500">Pick a client, name the project and describe what the videos should show.</p>
      )}
    </form>
  );
}

function SectionTitle({ n, title }: { n: number; title: string }) {
  return (
    <h2 className="flex items-center gap-3 text-base font-semibold">
      <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-zinc-900 text-xs text-white">{n}</span>
      {title}
    </h2>
  );
}

function Field({ label, hint, value, onChange }: { label: string; hint?: string; value: string; onChange: (v: string) => void }) {
  return (
    <label className="block space-y-1.5">
      <span className="text-sm font-medium">
        {label} {hint && <span className="font-normal text-zinc-400">· {hint}</span>}
      </span>
      <textarea className={`${inputCls} min-h-20`} value={value} maxLength={3000} onChange={(e) => onChange(e.target.value)} />
    </label>
  );
}

function OptionRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="space-y-1.5">
      <span className="text-sm font-medium">{label}</span>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
    </div>
  );
}

export function Toggle({ checked, onChange, label, hint }: { checked: boolean; onChange: (v: boolean) => void; label: string; hint?: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-3">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        onClick={() => onChange(!checked)}
        className={`relative mt-0.5 h-5 w-9 shrink-0 rounded-full transition ${checked ? "bg-zinc-900" : "bg-zinc-300"}`}
      >
        <span className={`absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition ${checked ? "left-4" : "left-0.5"}`} />
      </button>
      <span className="text-sm">
        {label}
        {hint && <span className="block text-xs text-zinc-500">{hint}</span>}
      </span>
    </label>
  );
}

export function DropZone({ onFiles, compact = false }: { onFiles: (files: FileList) => void; compact?: boolean }) {
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => input.current?.click()}
      onKeyDown={(e) => (e.key === "Enter" || e.key === " ") && input.current?.click()}
      onDragOver={(e) => {
        e.preventDefault();
        setOver(true);
      }}
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        e.preventDefault();
        setOver(false);
        if (e.dataTransfer.files.length) onFiles(e.dataTransfer.files);
      }}
      className={`flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed text-center transition ${
        compact ? "px-4 py-6" : "px-6 py-12"
      } ${over ? "border-zinc-900 bg-zinc-50" : "border-zinc-300 hover:border-zinc-500"}`}
    >
      <div className="text-base font-semibold">Drop videos here or click to choose</div>
      <div className="mt-1 text-sm text-zinc-500">MP4, MOV or WebM · up to 10 GB each · as many as you like</div>
      <input
        ref={input}
        type="file"
        multiple
        accept="video/mp4,video/quicktime,video/webm,.mp4,.mov,.m4v,.webm"
        className="hidden"
        onChange={(e) => {
          if (e.target.files?.length) onFiles(e.target.files);
          e.target.value = "";
        }}
      />
    </div>
  );
}
