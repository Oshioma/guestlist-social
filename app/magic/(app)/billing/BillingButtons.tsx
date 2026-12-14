"use client";

import { useState, useTransition } from "react";
import { openPortalAction, startCheckoutAction } from "../../commercial-actions";

/** Sends the owner to Stripe (Checkout or the customer portal). Nothing is charged until they confirm there. */
export function BillingButton({
  kind,
  planId,
  label,
  primary = false,
}: {
  kind: "checkout" | "portal";
  planId?: "builder" | "agency";
  label: string;
  primary?: boolean;
}) {
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      <button
        type="button"
        className={`mg-btn${primary ? " mg-btn-primary" : ""}`}
        style={{ width: "100%" }}
        disabled={pending}
        onClick={() =>
          start(async () => {
            setError(null);
            const res = kind === "checkout" && planId ? await startCheckoutAction(planId) : await openPortalAction();
            if (res.ok) window.location.assign(res.data.url);
            else setError(res.error);
          })
        }
      >
        {pending ? "Opening Stripe…" : label}
      </button>
      {error && (
        <p role="alert" style={{ margin: "8px 0 0", color: "var(--red)", fontSize: 13 }}>
          {error}
        </p>
      )}
    </div>
  );
}
