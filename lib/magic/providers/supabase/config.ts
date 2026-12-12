// Supabase OAuth app configuration for Magic Setup (an OAuth app published
// from a Supabase organisation's settings). Env names only are ever surfaced
// to the UI (see ../registry.ts); values never leave the server.

import "server-only";

export type SupabaseOAuthConfig = { clientId: string; clientSecret: string };

export function supabaseOAuthConfig(): SupabaseOAuthConfig | null {
  const clientId = process.env.MAGIC_SUPABASE_OAUTH_CLIENT_ID;
  const clientSecret = process.env.MAGIC_SUPABASE_OAUTH_CLIENT_SECRET;
  if (!clientId || !clientSecret) return null;
  return { clientId, clientSecret };
}

export const SUPABASE_API = "https://api.supabase.com";
