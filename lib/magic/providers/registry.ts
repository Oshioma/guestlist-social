// Activation status of each provider integration: which app registrations and
// env vars are present. Server-only, because it reads env. It returns env var
// NAMES, never values.
//
// Until an adapter's stage ships, it reports `not_implemented`, so the UI
// never shows a fake "Connect" button that pretends to work.

import "server-only";
import type { MagicProviderId } from "../config/providers";
import type { ProviderActivation } from "./types";

type Requirement = {
  env: string[];
  steps: string[];
  implemented: boolean;
};

// Kept in sync with docs/magic/PROVIDER_CAPABILITIES.md §Activation.
const REQUIREMENTS: Record<MagicProviderId, Requirement> = {
  github: {
    env: [
      "MAGIC_GITHUB_APP_SLUG",
      "MAGIC_GITHUB_CLIENT_ID",
      "MAGIC_GITHUB_CLIENT_SECRET",
      "MAGIC_GITHUB_WEBHOOK_SECRET",
      "MAGIC_ENCRYPTION_KEY",
    ],
    steps: [
      "Create a GitHub App (Settings → Developer settings → GitHub Apps) named “Magic Setup”. Make it public so customers can install it.",
      "Callback URL: https://guestlistsocial.com/api/magic/oauth/github/callback. Turn ON “Expire user authorization tokens” and “Request user authorization (OAuth) during installation”. Setup URL: leave blank.",
      "Permissions: Repository creation (read and write) if GitHub offers it; otherwise Repository → Administration (read and write), which is what GitHub's docs list for creating repositories. Plus Repository → Contents (read and write), Metadata (read-only), Workflows (read and write). Nothing else. If creating a repository fails with a permission error, add Administration.",
      "Webhook: active, URL https://guestlistsocial.com/api/magic/webhooks/github, a long random secret. Subscribe to: Repository, Push (installation and authorization events are always sent).",
      "Copy the app slug, client ID, a generated client secret and the webhook secret into Vercel env (Production), plus MAGIC_ENCRYPTION_KEY if it isn't set yet, then redeploy.",
    ],
    implemented: true,
  },
  vercel: {
    env: ["MAGIC_VERCEL_INTEGRATION_SLUG", "MAGIC_VERCEL_CLIENT_ID", "MAGIC_VERCEL_CLIENT_SECRET", "MAGIC_ENCRYPTION_KEY"],
    steps: [
      "In Vercel: Integrations Console → Create. Name “Magic Setup”, URL slug e.g. magic-setup. Add the EULA and privacy policy links, logo and short description Vercel asks for.",
      "Redirect URL: https://guestlistsocial.com/api/magic/oauth/vercel/callback. Configuration URL: https://guestlistsocial.com/magic/connect.",
      "API scopes (read/write unless noted): Projects, Deployments, Project Environment Variables (all variables, i.e. global-project-env-vars), Domains (needed in Stage 7; asking now avoids re-approval later), Teams (read), User (read), Integration configuration (read).",
      "Webhook URL: https://guestlistsocial.com/api/magic/webhooks/vercel. Events: deployment.created, deployment.succeeded, deployment.error, deployment.canceled, project.removed, integration-configuration.removed. (Signed with the client secret, so there is no separate webhook secret.)",
      "Submit the integration (it doesn't need a Marketplace listing; it installs by link). Copy the slug, client ID and client secret into Vercel env (Production) and redeploy.",
    ],
    implemented: true,
  },
  supabase: {
    env: ["MAGIC_SUPABASE_OAUTH_CLIENT_ID", "MAGIC_SUPABASE_OAUTH_CLIENT_SECRET"],
    steps: [
      "In a Supabase organization you control (ideally not the one hosting this app's data), open Organization settings → OAuth Apps → Add application.",
      "Redirect URI: https://guestlistsocial.com/api/magic/oauth/supabase/callback (exactly; Supabase compares it character for character).",
      "Scopes: Organizations (read), Projects (read and write), Database (read and write), Auth (read and write), Secrets (read). Scopes are fixed on the app; they can't be requested per sign-in.",
      "Copy the client ID and client secret into Vercel env as MAGIC_SUPABASE_OAUTH_CLIENT_ID and MAGIC_SUPABASE_OAUTH_CLIENT_SECRET, then redeploy.",
      "Note: Supabase's Management API rate limit (120 requests per minute per endpoint) is shared by every customer using this OAuth app.",
    ],
    implemented: true,
  },
  resend: {
    // No env needed: by default Magic serves its own Client ID Metadata
    // Document (/api/magic/oauth/clients/resend.json) and uses its URL as the
    // client_id. Optionally pre-register instead (MAGIC_RESEND_OAUTH_CLIENT_ID
    // + MAGIC_RESEND_OAUTH_CLIENT_SECRET); MAGIC_RESEND_DISABLED=1 switches it off.
    env: [],
    steps: [
      "Nothing to register: Magic identifies itself to Resend with https://guestlistsocial.com/api/magic/oauth/clients/resend.json (a public client metadata document).",
      "Optional: register a confidential client instead with POST https://api.resend.com/oauth/register (redirect URI https://guestlistsocial.com/api/magic/oauth/resend/callback, scope full_access, token_endpoint_auth_method client_secret_basic) and set MAGIC_RESEND_OAUTH_CLIENT_ID and MAGIC_RESEND_OAUTH_CLIENT_SECRET in Vercel.",
    ],
    implemented: true,
  },
  stripe: {
    // Customers add their own keys per website (no Connect OAuth app needed).
    env: [],
    steps: [
      "Nothing to register: each customer pastes their own Stripe keys on a website's Payments page.",
      "Magic checks them with Stripe and saves them on that website's Vercel project; Magic never stores them.",
    ],
    implemented: true,
  },
};

export function providerActivation(id: MagicProviderId): ProviderActivation {
  const req = REQUIREMENTS[id];
  const missingEnv = req.env.filter((name) => !process.env[name]);
  const status = !req.implemented
    ? "not_implemented"
    : id === "resend" && process.env.MAGIC_RESEND_DISABLED === "1"
      ? "awaiting_app_registration"
    : missingEnv.length > 0
      ? "awaiting_app_registration"
      : "available";
  return { provider: id, status, missingEnv, operatorSteps: req.steps };
}

export function allProviderActivations(): ProviderActivation[] {
  return (Object.keys(REQUIREMENTS) as MagicProviderId[]).map(providerActivation);
}
