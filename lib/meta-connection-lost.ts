import "server-only";

import type { SupabaseClient } from "@supabase/supabase-js";

// A Meta token can die long before its expiry date: Facebook invalidates the
// session when the person who connected changes their password, logs out
// everywhere, or trips a security check (OAuthException code 190, e.g.
// subcode 460 "The session has been invalidated…"). token_expires_at still
// looks healthy, so the expiry-based warnings stay green while every publish
// fails. This detects that case from the publish queue instead.
//
// A connection is "lost" when the most recent publish attempt for that
// client + platform since it was last (re)connected failed with code 190.
// Reconnecting bumps connected_meta_accounts.updated_at, so the warning clears
// itself without any extra state.

// How far back to look for publish attempts.
const LOOKBACK_DAYS = 90;

// Meta's "invalid OAuth access token" error code, as it appears in the raw
// Graph error body that meta-publish.ts stores in proofer_publish_queue.notes.
const AUTH_ERROR_RE = /"code"\s*:\s*190\b/;

export function isMetaAuthError(notes: string | null | undefined): boolean {
  return !!notes && AUTH_ERROR_RE.test(notes);
}

export function connectionKey(clientId: number, platform: string): string {
  return `${clientId}:${platform}`;
}

/**
 * Return the connections (keyed by connectionKey) whose latest publish since
 * they were connected failed because Meta revoked the session, mapped to when
 * that failure happened.
 *
 * `admin` is a service-role client; `clientIds` MUST already be scoped to the
 * viewer's own clients — both reads below filter on them.
 */
export async function findLostMetaConnections(
  admin: SupabaseClient,
  clientIds: number[]
): Promise<Map<string, string>> {
  const lost = new Map<string, string>();
  if (clientIds.length === 0) return lost;

  try {
    const since = new Date(
      Date.now() - LOOKBACK_DAYS * 24 * 60 * 60 * 1000
    ).toISOString();

    const [{ data: accounts }, { data: attempts }] = await Promise.all([
      admin
        .from("connected_meta_accounts")
        .select("client_id, platform, updated_at")
        .in("client_id", clientIds),
      admin
        .from("proofer_publish_queue")
        .select("platform, status, notes, updated_at, proofer_posts!inner(client_id)")
        .in("proofer_posts.client_id", clientIds)
        .in("status", ["published", "failed"])
        .gte("updated_at", since)
        .order("updated_at", { ascending: false })
        .limit(2000),
    ]);

    // Latest attempt per client + platform (rows arrive newest first).
    type Attempt = { status: string; notes: string | null; updatedAt: string };
    const latest = new Map<string, Attempt>();
    for (const row of attempts ?? []) {
      const post = (row as { proofer_posts: unknown }).proofer_posts as
        | { client_id: number }
        | { client_id: number }[]
        | null;
      const clientId = Array.isArray(post) ? post[0]?.client_id : post?.client_id;
      if (clientId == null) continue;
      const key = connectionKey(Number(clientId), row.platform as string);
      if (latest.has(key)) continue;
      latest.set(key, {
        status: row.status as string,
        notes: (row.notes as string | null) ?? null,
        updatedAt: row.updated_at as string,
      });
    }

    for (const acc of accounts ?? []) {
      const key = connectionKey(Number(acc.client_id), acc.platform as string);
      const attempt = latest.get(key);
      if (!attempt || attempt.status !== "failed") continue;
      if (!isMetaAuthError(attempt.notes)) continue;
      // A failure from before the latest (re)connect is already fixed.
      const connectedAt = new Date(acc.updated_at as string).getTime();
      if (new Date(attempt.updatedAt).getTime() <= connectedAt) continue;
      lost.set(key, attempt.updatedAt);
    }
  } catch {
    // Best-effort: a failed check must never break the page showing it.
  }
  return lost;
}
