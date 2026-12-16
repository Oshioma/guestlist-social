"use client";

// Stripe keys form. Deliberately NOT draft-saved: every text field here is a
// secret (the user-wide "forms auto-save drafts" rule excludes passwords and
// card/payment credentials), so nothing is written to localStorage, the
// inputs are password-type with autocomplete off, and the fields are cleared
// as soon as the keys are saved or the request fails.

import { useState, useTransition } from "react";
import { forgetStripeAction, saveStripeKeysAction } from "../../../../commercial-actions";

export function StripeKeysForm({ projectId, connected, canWrite }: { projectId: string; connected: boolean; canWrite: boolean }) {
  const [secretKey, setSecretKey] = useState("");
  const [publishableKey, setPublishableKey] = useState("");
  const [allowLive, setAllowLive] = useState(false);
  const [replaceExisting, setReplaceExisting] = useState(false);
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const isLive = /^(sk|rk|pk)_live_/.test(secretKey.trim()) || /^pk_live_/.test(publishableKey.trim());

  function clear() {
    setSecretKey("");
    setPublishableKey("");
  }

  return (
    <form
      className="mg-stack"
      autoComplete="off"
      onSubmit={(e) => {
        e.preventDefault();
        start(async () => {
          setError(null);
          setDone(null);
          const res = await saveStripeKeysAction(projectId, { secretKey, publishableKey, allowLive, replaceExisting });
          clear();
          if (res.ok) {
            setDone(
              `Saved ${res.data.mode} keys for ${res.data.accountName} on Vercel (${res.data.configured.join(", ")}). Redeploy the website for it to use them.`
            );
            setAllowLive(false);
            setReplaceExisting(false);
          } else {
            setError(`${res.error} For your safety the fields were cleared; paste the keys again.`);
          }
        });
      }}
    >
      <div className="mg-field">
        <label htmlFor="stripe-sk">Secret key</label>
        <input
          id="stripe-sk"
          name="stripe-secret-key"
          type="password"
          className="mg-input"
          autoComplete="off"
          spellCheck={false}
          placeholder="sk_test_… or rk_test_…"
          value={secretKey}
          onChange={(e) => setSecretKey(e.target.value)}
          required
          disabled={!canWrite || pending}
        />
      </div>
      <div className="mg-field">
        <label htmlFor="stripe-pk">Publishable key</label>
        <input
          id="stripe-pk"
          name="stripe-publishable-key"
          type="password"
          className="mg-input"
          autoComplete="off"
          spellCheck={false}
          placeholder="pk_test_…"
          value={publishableKey}
          onChange={(e) => setPublishableKey(e.target.value)}
          required
          disabled={!canWrite || pending}
        />
      </div>
      {isLive && (
        <label className="mg-row" style={{ gap: 8, alignItems: "flex-start" }}>
          <input type="checkbox" checked={allowLive} onChange={(e) => setAllowLive(e.target.checked)} disabled={!canWrite || pending} />
          <span>
            <strong>Use live keys.</strong> Real cards will be charged on your website. Test with your test keys first if you haven&apos;t.
          </span>
        </label>
      )}
      <label className="mg-row" style={{ gap: 8, alignItems: "flex-start" }}>
        <input type="checkbox" checked={replaceExisting} onChange={(e) => setReplaceExisting(e.target.checked)} disabled={!canWrite || pending} />
        <span className="mg-muted">Replace the existing keys if the website already has some that Magic didn&apos;t add.</span>
      </label>
      <div className="mg-row" style={{ gap: 8 }}>
        <button type="submit" className="mg-btn mg-btn-primary" disabled={!canWrite || pending || !secretKey || !publishableKey}>
          {pending ? "Checking with Stripe…" : connected ? "Replace keys" : "Check and save keys"}
        </button>
        {connected && (
          <button
            type="button"
            className="mg-btn"
            disabled={!canWrite || pending}
            onClick={() =>
              start(async () => {
                setError(null);
                const res = await forgetStripeAction(projectId);
                if (res.ok) setDone("Magic stopped tracking Stripe for this website. The keys are still on Vercel; remove them there or roll them in Stripe.");
                else setError(res.error);
              })
            }
          >
            Stop tracking
          </button>
        )}
      </div>
      {!canWrite && <p className="mg-faint" style={{ margin: 0 }}>Ask a workspace owner or admin to add the keys.</p>}
      {error && <p role="alert" style={{ margin: 0, color: "var(--red)" }}>{error}</p>}
      {done && <p role="status" style={{ margin: 0, color: "var(--green, #137333)" }}>{done}</p>}
    </form>
  );
}
