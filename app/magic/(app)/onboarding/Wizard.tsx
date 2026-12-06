"use client";

// One question at a time. Each answer is saved to the server immediately (the
// same row Claude's magic_update_requirements tool writes), and typed-but-
// unsent text is kept as a local draft so a refresh never loses it.

import { useEffect, useMemo, useState, useTransition } from "react";
import Link from "next/link";
import {
  SITE_TYPES,
  ONBOARDING_STEPS,
  stepIndex,
  suggestedAccountsAnswer,
  type OnboardingStepId,
  type Requirements,
  type YesNoUnsure,
} from "@/lib/magic/requirements";
import { getProviderInfo } from "@/lib/magic/config/providers";
import { DOMAIN_WORKFLOW_COPY } from "@/lib/magic/domains";
import { saveOnboardingAnswer, beginWebsite, detectDomain, type OnboardingSnapshot } from "../../actions";
import { useDraft } from "../../_components/useDraft";
import { ProviderGlyph } from "../../_components/Brand";

const NECESSITY: Record<string, { label: string; tone: string }> = {
  required: { label: "Needed", tone: "ok" },
  recommended: { label: "Recommended", tone: "info" },
  optional: { label: "Optional", tone: "" },
  not_needed: { label: "Not needed yet", tone: "" },
};

type YesNoOption = { value: YesNoUnsure; label: string; hint: string };

export function Wizard({ initial }: { initial: OnboardingSnapshot | null }) {
  const [snap, setSnap] = useState<OnboardingSnapshot | null>(initial);
  const [step, setStep] = useState<OnboardingStepId>(initial?.onboarding_step ?? "site_type");
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [pending, start] = useTransition();
  const req: Requirements = snap?.requirements ?? {};

  // Free-text answers are drafted locally until sent (never secrets).
  const draft = useDraft(`onboarding:${snap?.id ?? "new"}`, {
    name: req.name ?? "",
    description: req.description ?? "",
    domain: req.domain ?? "",
  });

  const idx = stepIndex(step);
  const progress = Math.round((idx / (ONBOARDING_STEPS.length - 1)) * 100);
  const current = ONBOARDING_STEPS[idx];

  useEffect(() => {
    document.getElementById("mg-question")?.focus();
  }, [step]);

  const save = (patch: Partial<Record<keyof Requirements, unknown>>) => {
    setError(null);
    start(async () => {
      const res = snap ? await saveOnboardingAnswer(snap.id, patch) : await beginWebsite(patch);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      setSnap(res.data);
      setSavedAt(Date.now());
      // The answer is now stored server-side: drop the local draft copy.
      draft.clear();
      setStep(res.data.onboarding_step);
    });
  };

  const back = () => {
    if (idx > 0) setStep(ONBOARDING_STEPS[idx - 1].id);
  };

  return (
    <div className="mg-wizard">
      <div className="mg-progress" aria-hidden="true">
        <span style={{ width: `${Math.max(4, progress)}%` }} />
      </div>
      <p className="mg-faint" style={{ marginBottom: 8 }}>
        {step === "review" ? "All done" : `Question ${idx + 1} of ${ONBOARDING_STEPS.length - 1}`}
      </p>
      <h1 id="mg-question" className="mg-question" tabIndex={-1}>
        {current.question}
      </h1>
      <p className="mg-help">{current.help}</p>

      {error && (
        <div className="mg-callout red" role="alert" style={{ marginTop: 16 }}>
          {error}
        </div>
      )}

      {step === "site_type" && (
        <div className="mg-choices">
          {SITE_TYPES.map((t) => (
            <button
              key={t.id}
              type="button"
              className="mg-choice"
              aria-pressed={req.siteType === t.id}
              disabled={pending}
              onClick={() => save({ siteType: t.id })}
            >
              <strong>{t.label}</strong>
              <span>{t.hint}</span>
            </button>
          ))}
        </div>
      )}

      {step === "name" && (
        <TextStep
          id="name"
          value={draft.values.name}
          onChange={(v) => draft.set("name", v)}
          placeholder="e.g. Still Point Yoga"
          maxLength={80}
          pending={pending}
          onSubmit={() => save({ name: draft.values.name })}
        />
      )}

      {step === "description" && (
        <TextStep
          id="description"
          multiline
          value={draft.values.description}
          onChange={(v) => draft.set("description", v)}
          placeholder="A website for my yoga studio where people can see the timetable and book classes."
          maxLength={1000}
          pending={pending}
          allowEmpty
          onSubmit={() => save({ description: draft.values.description })}
        />
      )}

      {step === "domain" && (
        <DomainStep
          hasDomain={req.hasDomain}
          domain={draft.values.domain}
          onDomainChange={(v) => draft.set("domain", v)}
          pending={pending}
          onAnswer={(hasDomain, domain) => save(hasDomain === "yes" ? { hasDomain, domain } : { hasDomain })}
        />
      )}

      {step === "accounts" && (
        <YesNo
          value={req.needsAccounts}
          suggested={suggestedAccountsAnswer(req.siteType)}
          pending={pending}
          options={[
            { value: "yes", label: "Yes", hint: "People create an account and log in" },
            { value: "no", label: "No", hint: "Everything is public" },
            { value: "unsure", label: "Not sure yet", hint: "We'll keep it simple and you can add it later" },
          ]}
          onAnswer={(v) => save({ needsAccounts: v })}
        />
      )}

      {step === "email" && (
        <YesNo
          value={req.needsEmail}
          pending={pending}
          options={[
            { value: "yes", label: "Yes", hint: "Confirmations, notifications or contact-form messages" },
            { value: "no", label: "No", hint: "Not right now" },
            { value: "unsure", label: "Not sure yet", hint: "You can add it later" },
          ]}
          onAnswer={(v) => save({ needsEmail: v })}
        />
      )}

      {step === "payments" && (
        <YesNo
          value={req.needsPayments}
          pending={pending}
          options={[
            { value: "yes", label: "Yes", hint: "Take card payments" },
            { value: "no", label: "No", hint: "Not right now" },
            { value: "unsure", label: "Not sure yet", hint: "You can add it later" },
          ]}
          onAnswer={(v) => save({ needsPayments: v })}
        />
      )}

      {step === "review" && snap?.setup_plan && <Review snap={snap} onEdit={(s) => setStep(s)} />}

      <div className="mg-wizard-actions">
        {idx > 0 ? (
          <button type="button" className="mg-btn mg-btn-ghost" onClick={back} disabled={pending}>
            ← Back
          </button>
        ) : (
          <span />
        )}
        <span className="mg-saved" aria-live="polite">
          {pending ? "Saving…" : savedAt ? "Saved. You can continue here or in Claude." : snap ? "Your answers are saved as you go." : ""}
        </span>
      </div>
    </div>
  );
}

function TextStep(props: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  onSubmit: () => void;
  placeholder: string;
  maxLength: number;
  pending: boolean;
  multiline?: boolean;
  allowEmpty?: boolean;
}) {
  const canSubmit = props.allowEmpty || props.value.trim().length > 0;
  return (
    <form
      style={{ marginTop: 22 }}
      onSubmit={(e) => {
        e.preventDefault();
        if (canSubmit) props.onSubmit();
      }}
      className="mg-stack"
    >
      <label htmlFor={`mg-${props.id}`} className="sr-only">
        Your answer
      </label>
      {props.multiline ? (
        <textarea
          id={`mg-${props.id}`}
          className="mg-textarea"
          value={props.value}
          maxLength={props.maxLength}
          placeholder={props.placeholder}
          onChange={(e) => props.onChange(e.target.value)}
          autoFocus
        />
      ) : (
        <input
          id={`mg-${props.id}`}
          className="mg-input"
          value={props.value}
          maxLength={props.maxLength}
          placeholder={props.placeholder}
          onChange={(e) => props.onChange(e.target.value)}
          autoFocus
        />
      )}
      <div className="mg-row">
        <button type="submit" className="mg-btn mg-btn-primary" disabled={!canSubmit || props.pending}>
          Continue
        </button>
        {props.allowEmpty && !props.value.trim() && <span className="mg-faint">You can skip this one.</span>}
      </div>
    </form>
  );
}

function YesNo(props: {
  value: YesNoUnsure | undefined;
  suggested?: YesNoUnsure;
  options: YesNoOption[];
  pending: boolean;
  onAnswer: (v: YesNoUnsure) => void;
}) {
  return (
    <div className="mg-choices" style={{ gridTemplateColumns: "1fr" }}>
      {props.options.map((o) => (
        <button
          key={o.value}
          type="button"
          className="mg-choice"
          aria-pressed={props.value === o.value}
          disabled={props.pending}
          onClick={() => props.onAnswer(o.value)}
        >
          <strong>
            {o.label}
            {props.suggested === o.value && !props.value && (
              <span className="mg-badge info plain" style={{ marginLeft: 8, display: "inline-flex" }}>
                Usual for this kind of website
              </span>
            )}
          </strong>
          <span>{o.hint}</span>
        </button>
      ))}
    </div>
  );
}

function DomainStep(props: {
  hasDomain: YesNoUnsure | undefined;
  domain: string;
  onDomainChange: (v: string) => void;
  pending: boolean;
  onAnswer: (hasDomain: YesNoUnsure, domain?: string) => void;
}) {
  const [owns, setOwns] = useState(props.hasDomain === "yes");
  const [checking, startCheck] = useTransition();
  const [detected, setDetected] = useState<string | null>(null);
  const [detectErr, setDetectErr] = useState<string | null>(null);

  if (!owns) {
    return (
      <div className="mg-choices" style={{ gridTemplateColumns: "1fr" }}>
        <button type="button" className="mg-choice" disabled={props.pending} onClick={() => setOwns(true)}>
          <strong>Yes, I have one</strong>
          <span>We'll check where it's managed and connect it for you</span>
        </button>
        <button type="button" className="mg-choice" aria-pressed={props.hasDomain === "no"} disabled={props.pending} onClick={() => props.onAnswer("no")}>
          <strong>No, not yet</strong>
          <span>Go live on a free .vercel.app address now and add a domain later</span>
        </button>
        <button type="button" className="mg-choice" aria-pressed={props.hasDomain === "unsure"} disabled={props.pending} onClick={() => props.onAnswer("unsure")}>
          <strong>I'm not sure</strong>
          <span>No problem: we'll start on a free address</span>
        </button>
      </div>
    );
  }

  return (
    <form
      style={{ marginTop: 22 }}
      className="mg-stack"
      onSubmit={(e) => {
        e.preventDefault();
        if (props.domain.trim()) props.onAnswer("yes", props.domain);
      }}
    >
      <label htmlFor="mg-domain" className="mg-field">
        <span style={{ fontSize: 13, fontWeight: 500, color: "var(--ink-2)" }}>Your domain</span>
      </label>
      <input
        id="mg-domain"
        className="mg-input"
        value={props.domain}
        placeholder="mybakery.com"
        inputMode="url"
        autoCapitalize="none"
        spellCheck={false}
        onChange={(e) => {
          props.onDomainChange(e.target.value);
          setDetected(null);
          setDetectErr(null);
        }}
        autoFocus
      />
      {detected && <div className="mg-callout green">{detected}</div>}
      {detectErr && <div className="mg-callout amber">{detectErr}</div>}
      <div className="mg-row">
        <button type="submit" className="mg-btn mg-btn-primary" disabled={!props.domain.trim() || props.pending}>
          Continue
        </button>
        <button
          type="button"
          className="mg-btn"
          disabled={!props.domain.trim() || checking}
          onClick={() =>
            startCheck(async () => {
              const r = await detectDomain(props.domain);
              if (r.ok) setDetected(r.data.summary);
              else setDetectErr(r.error);
            })
          }
        >
          {checking ? "Checking…" : "Check where it's managed"}
        </button>
        <button type="button" className="mg-btn mg-btn-ghost" onClick={() => setOwns(false)}>
          I don't have one
        </button>
      </div>
    </form>
  );
}

function Review({ snap, onEdit }: { snap: OnboardingSnapshot; onEdit: (s: OnboardingStepId) => void }) {
  const plan = snap.setup_plan!;
  const r = snap.requirements;
  const siteLabel = useMemo(() => SITE_TYPES.find((t) => t.id === r.siteType)?.label ?? "Website", [r.siteType]);
  const services = plan.services.filter((s) => s.necessity !== "not_needed");
  const skipped = plan.services.filter((s) => s.necessity === "not_needed");

  return (
    <div className="mg-stack" style={{ marginTop: 22 }}>
      <div className="mg-panel mg-panel-pad">
        <div className="mg-spread">
          <div>
            <strong style={{ fontSize: 17 }}>{snap.name}</strong>
            <div className="mg-faint">
              {siteLabel} · {plan.templateLabel}
            </div>
          </div>
          <button type="button" className="mg-btn mg-btn-sm" onClick={() => onEdit("site_type")}>
            Change answers
          </button>
        </div>
        <ul style={{ margin: "12px 0 0", paddingLeft: 18, color: "var(--ink-2)", fontSize: 14 }}>
          {plan.summary.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ul>
      </div>

      <div className="mg-panel">
        <div className="mg-panel-head">
          <h2>The accounts your website needs</h2>
        </div>
        <div className="mg-panel-pad" style={{ paddingTop: 4, paddingBottom: 4 }}>
          {services.map((s) => {
            const info = getProviderInfo(s.provider);
            const n = NECESSITY[s.necessity];
            return (
              <div key={s.provider} className="mg-svc">
                <ProviderGlyph id={s.provider} size={36} />
                <div>
                  <strong>{info?.name}</strong>
                  <p className="mg-muted" style={{ fontSize: 14 }}>
                    {info?.plainEnglish}
                  </p>
                  <p className="mg-faint" style={{ marginTop: 4 }}>
                    {s.reason}
                  </p>
                </div>
                <span className={`mg-badge ${n.tone}`}>{n.label}</span>
              </div>
            );
          })}
        </div>
        {skipped.length > 0 && (
          <div className="mg-panel-pad mg-faint" style={{ borderTop: "1px solid var(--line)" }}>
            Not needed yet: {skipped.map((s) => getProviderInfo(s.provider)?.name).join(", ")}. Magic won't create
            anything you don't need.
          </div>
        )}
      </div>

      <div className="mg-panel mg-panel-pad">
        <strong>Your web address</strong>
        <p className="mg-muted" style={{ fontSize: 14, marginTop: 4 }}>
          {DOMAIN_WORKFLOW_COPY[plan.domainWorkflow].plain}
        </p>
      </div>

      <div className="mg-callout amber">
        <strong>About costs.</strong>
        <ul style={{ margin: "6px 0 0", paddingLeft: 18 }}>
          {plan.costNotes.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
      </div>

      <div className="mg-panel mg-panel-pad">
        <strong>What happens next</strong>
        <p className="mg-muted" style={{ fontSize: 14, marginTop: 4 }}>
          Nothing has been created yet. Next you'll connect each account with a click, then Magic builds everything and
          checks it works. Automatic setup is being switched on one platform at a time during early access, and your
          Connections page shows what's ready.
        </p>
        <div className="mg-row" style={{ marginTop: 12 }}>
          <Link href="/magic/connect" className="mg-btn mg-btn-primary">
            See connections
          </Link>
          <Link href={`/magic/projects/${snap.id}`} className="mg-btn">
            Open website overview
          </Link>
          <Link href="/magic/claude" className="mg-btn mg-btn-ghost">
            Continue in Claude
          </Link>
        </div>
      </div>
    </div>
  );
}
