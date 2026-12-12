// Vercel Integration configuration for Magic Setup (connectable-account
// integration from the Vercel Integrations Console). Env names only are ever
// surfaced to the UI (see ../registry.ts); values never leave the server.

import "server-only";

export type VercelConfig = {
  slug: string;
  clientId: string;
  clientSecret: string;
};

export function vercelConfig(): VercelConfig | null {
  const slug = process.env.MAGIC_VERCEL_INTEGRATION_SLUG;
  const clientId = process.env.MAGIC_VERCEL_CLIENT_ID;
  const clientSecret = process.env.MAGIC_VERCEL_CLIENT_SECRET;
  if (!slug || !clientId || !clientSecret) return null;
  return { slug, clientId, clientSecret };
}

export const VERCEL_API = "https://api.vercel.com";
export const VERCEL_WEB = "https://vercel.com";
/** Vercel's own GitHub App: the customer must install it for Git-linked deploys. */
export const VERCEL_GITHUB_APP_INSTALL_URL = "https://github.com/apps/vercel/installations/new";
