import { metaServiceClient } from "./meta-auth";

// One Facebook Page candidate returned by an OAuth login, with its linked
// Instagram professional account (if any). Stored in pending_meta_connections
// and passed to attachMetaPage once the user picks one. NOTE: `access_token`
// is a Page token — never send this shape to browser code.
export type PageCandidate = {
  id: string;
  name: string;
  access_token: string;
  ig_id: string | null;
  ig_username: string | null;
};

// Attach exactly ONE chosen Page (and its linked Instagram) to a client, and
// pin the client's fb_page / ig_handle to it so the publisher targets exactly
// this account and the wrong-account guard has something to check against.
// Service-role only (connected_meta_accounts has RLS with no policies).
export async function attachMetaPage(
  requestedClientId: number,
  page: PageCandidate,
  tokenExpiresAt: string | null
): Promise<{ fb: number; ig: number; clientId: number; error?: string }> {
  const admin = metaServiceClient();
  const now = new Date().toISOString();

  // If this Page (or its Instagram) is already connected to another account in
  // the same team, refresh that account instead of filling a fresh blank one.
  // Without this, every retry of "Add account" left another duplicate client.
  const accounts: ExistingAccountRef[] = [{ platform: "facebook", accountId: page.id }];
  if (page.ig_id) accounts.push({ platform: "instagram", accountId: page.ig_id });
  const clientId = await resolveAttachTarget(requestedClientId, accounts);
  const r = await attachMetaPageTo(clientId, page, tokenExpiresAt, now);
  return { ...r, clientId };
}

export type ExistingAccountRef = { platform: "facebook" | "instagram"; accountId: string };

// Pick the client a fresh connection should land on. Only redirects when the
// requested client is an untouched "New account" placeholder (no connections)
// AND a live (non-archived) account sharing one of its teams already has one of
// these Meta accounts connected. The placeholder is then ARCHIVED (not deleted)
// so it drops out of the lists but stays recoverable. Anything else — a named
// account, an account with connections, no match — keeps the requested client.
export async function resolveAttachTarget(
  requestedClientId: number,
  accounts: ExistingAccountRef[]
): Promise<number> {
  const admin = metaServiceClient();
  try {
    const { data: reqClient } = await admin
      .from("clients")
      .select("id, name, archived")
      .eq("id", requestedClientId)
      .maybeSingle();
    if (!reqClient || reqClient.archived || reqClient.name !== "New account") {
      return requestedClientId;
    }

    const { data: ownConn } = await admin
      .from("connected_meta_accounts")
      .select("id")
      .eq("client_id", requestedClientId)
      .limit(1);
    if ((ownConn ?? []).length > 0) return requestedClientId;

    // Teams the placeholder belongs to → every other account in those teams.
    const { data: myTeams } = await admin
      .from("team_accounts")
      .select("team_id")
      .eq("client_id", requestedClientId);
    const teamIds = (myTeams ?? []).map((r) => r.team_id as string);
    if (teamIds.length === 0) return requestedClientId;

    const { data: siblings } = await admin
      .from("team_accounts")
      .select("client_id")
      .in("team_id", teamIds);
    const siblingIds = Array.from(
      new Set((siblings ?? []).map((r) => Number(r.client_id)))
    ).filter((id) => id !== requestedClientId);
    if (siblingIds.length === 0) return requestedClientId;

    // Ignore archived accounts — never resurrect something someone archived.
    const { data: liveRows } = await admin
      .from("clients")
      .select("id")
      .in("id", siblingIds)
      .eq("archived", false);
    const liveIds = (liveRows ?? []).map((r) => Number(r.id));
    if (liveIds.length === 0) return requestedClientId;

    let match: number | null = null;
    for (const a of accounts) {
      const { data: hits } = await admin
        .from("connected_meta_accounts")
        .select("client_id")
        .in("client_id", liveIds)
        .eq("platform", a.platform)
        .eq("account_id", a.accountId);
      const ids = (hits ?? []).map((h) => Number(h.client_id)).sort((x, y) => x - y);
      if (ids.length > 0) {
        match = ids[0];
        break;
      }
    }
    if (match === null) return requestedClientId;

    await admin.from("clients").update({ archived: true }).eq("id", requestedClientId);
    return match;
  } catch (e) {
    // Best-effort: on any lookup failure, fall back to the original behaviour.
    console.error("resolveAttachTarget error:", e);
    return requestedClientId;
  }
}

async function attachMetaPageTo(
  clientId: number,
  page: PageCandidate,
  tokenExpiresAt: string | null,
  now: string
): Promise<{ fb: number; ig: number; error?: string }> {
  const admin = metaServiceClient();

  const { error: fbErr } = await admin.from("connected_meta_accounts").upsert(
    {
      client_id: clientId,
      platform: "facebook",
      account_id: page.id,
      account_name: page.name,
      access_token: page.access_token,
      token_expires_at: tokenExpiresAt,
      updated_at: now,
    },
    { onConflict: "client_id,platform,account_id" }
  );
  if (fbErr) return { fb: 0, ig: 0, error: fbErr.message };

  let ig = 0;
  if (page.ig_id) {
    const { error: igErr } = await admin.from("connected_meta_accounts").upsert(
      {
        client_id: clientId,
        platform: "instagram",
        account_id: page.ig_id,
        account_name: page.ig_username ?? "",
        // Instagram Graph API publishing uses the parent Page's token.
        access_token: page.access_token,
        token_expires_at: tokenExpiresAt,
        updated_at: now,
      },
      { onConflict: "client_id,platform,account_id" }
    );
    if (!igErr) ig = 1;
  }

  // Pin the client's declared Page/handle to what was picked — this is what
  // makes publishing target this account, and it auto-captures the handle so
  // it never has to be set by hand. Defensive: fb_page is a newer column, so
  // fall back to just ig_handle if the update rejects the column.
  const patch: Record<string, unknown> = { fb_page: page.name };
  if (page.ig_username) patch.ig_handle = page.ig_username;
  const upd = await admin.from("clients").update(patch).eq("id", clientId);
  if (upd.error && page.ig_username) {
    await admin.from("clients").update({ ig_handle: page.ig_username }).eq("id", clientId);
  }

  // Name a freshly-created placeholder account after the Page/handle it just
  // connected (the connect-first "Add account" flow inserts clients as
  // "New account"). Only rename placeholders, never a name someone chose.
  const displayName = page.name || page.ig_username;
  if (displayName) {
    await admin
      .from("clients")
      .update({ name: displayName })
      .eq("id", clientId)
      .eq("name", "New account");
  }

  return { fb: 1, ig };
}

// May this user attach/manage this client's account? Staff always; otherwise
// they must own or admin a team the client sits in. Service-role read.
export async function canManageClientAccount(
  userId: string,
  clientId: number,
  isStaff: boolean
): Promise<boolean> {
  if (isStaff) return true;
  const admin = metaServiceClient();
  const { data: teamRows } = await admin
    .from("team_accounts")
    .select("team_id")
    .eq("client_id", clientId);
  const teamIds = (teamRows ?? []).map((r) => r.team_id as string);
  if (teamIds.length === 0) return false;
  const { data: mem } = await admin
    .from("team_members")
    .select("team_id")
    .eq("user_id", userId)
    .in("team_id", teamIds)
    .in("role", ["owner", "admin"])
    .limit(1);
  return (mem?.length ?? 0) > 0;
}
