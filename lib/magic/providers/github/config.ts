// GitHub App configuration for Magic Setup. Env names only are ever surfaced
// to the UI (see ../registry.ts); values never leave the server.

import "server-only";

export type GithubConfig = {
  slug: string;
  clientId: string;
  clientSecret: string;
  webhookSecret: string | null;
};

export function githubConfig(): GithubConfig | null {
  const slug = process.env.MAGIC_GITHUB_APP_SLUG;
  const clientId = process.env.MAGIC_GITHUB_CLIENT_ID;
  const clientSecret = process.env.MAGIC_GITHUB_CLIENT_SECRET;
  if (!slug || !clientId || !clientSecret) return null;
  return { slug, clientId, clientSecret, webhookSecret: process.env.MAGIC_GITHUB_WEBHOOK_SECRET ?? null };
}

export const GITHUB_API = "https://api.github.com";
export const GITHUB_WEB = "https://github.com";
