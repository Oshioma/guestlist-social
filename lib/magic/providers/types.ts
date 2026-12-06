// The contract every Magic provider integration implements (GitHub, Vercel,
// Supabase, Resend, optional Stripe). Adapters are independent: each owns its
// OAuth flow, API client and error mapping, and none imports another.
//
// Adapters NEVER return secrets to callers outside lib/magic/providers. The
// workflow engine passes credentials by reference (connection id), and an
// adapter decrypts them only for the duration of one API call.

import type { MagicProviderId } from "../config/providers";

export type ActivationStatus =
  /** App registration / env not configured, so the integration can't be used yet. */
  | "awaiting_app_registration"
  /** Configured, waiting on a provider review/approval. */
  | "awaiting_provider_approval"
  /** Code for this provider ships in a later stage. */
  | "not_implemented"
  | "available";

export type ProviderActivation = {
  provider: MagicProviderId;
  status: ActivationStatus;
  /** Env vars that are missing (names only, never values). */
  missingEnv: string[];
  /** What the operator must do, in order, to activate it. */
  operatorSteps: string[];
};

export type ConnectionHealth = {
  ok: boolean;
  /** Plain-English status for Simple mode. */
  summary: string;
  /** Scopes actually granted, as reported by the provider. */
  grantedScopes?: string[];
  needsReauthorisation?: boolean;
};

/** A normalised provider error: callers branch on `kind`, never on raw text. */
export type ProviderErrorKind =
  | "unauthorised" // token expired/revoked → reconnect
  | "forbidden" // missing permission/scope
  | "not_found"
  | "conflict" // already exists → reconcile, don't duplicate
  | "rate_limited" // back off until retryAfterMs
  | "quota" // plan/free-tier limit (e.g. Supabase 2 free projects)
  | "validation"
  | "unavailable" // provider 5xx / timeout → retry
  | "unknown";

export class ProviderError extends Error {
  constructor(
    public readonly provider: MagicProviderId,
    public readonly kind: ProviderErrorKind,
    message: string,
    public readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "ProviderError";
  }

  get retryable(): boolean {
    return this.kind === "rate_limited" || this.kind === "unavailable";
  }
}

export type ResourceRef = {
  provider: MagicProviderId;
  resourceType: string;
  externalId: string;
  externalName?: string;
  externalUrl?: string;
  metadata?: Record<string, unknown>;
};

export interface ProviderAdapter {
  readonly id: MagicProviderId;
  activation(): ProviderActivation;
  /** Build the URL the customer visits to authorise Magic (state + PKCE stored server-side). */
  authorisationUrl(args: { accountId: string; userId: string; returnTo: string }): Promise<string>;
  /** Exchange the callback for tokens, encrypt + store them, return the connection id. */
  completeAuthorisation(args: { accountId: string; userId: string; params: URLSearchParams }): Promise<string>;
  /** Verify the stored connection still works and has the scopes Magic needs. */
  checkConnection(connectionId: string): Promise<ConnectionHealth>;
  /** Revoke Magic's access at the provider (best effort) and delete local credentials. */
  revoke(connectionId: string): Promise<void>;
}
