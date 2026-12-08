import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import TokenExpiryActions from "./TokenExpiryActions";
import { connectionKey, findLostMetaConnections } from "@/lib/meta-connection-lost";

type AccountRow = {
  client_id: number;
  platform: string;
  account_name: string | null;
  token_expires_at: string | null;
};

const WARN_DAYS = 7;

export default async function TokenExpiryBanner() {
  let accounts: AccountRow[] = [];
  let lostConns = new Map<string, string>();
  try {
    // SECURITY: connected_meta_accounts is read with the service role (RLS has
    // no policies), so it must be scoped to the viewer's own clients or it
    // leaks other teams' account names. `clients` is loaded with the session
    // client (RLS-enforced): staff see all, a team member sees only their
    // team's clients — filter the token read to exactly those ids.
    const supabase = await createClient();
    const { data: clientRows } = await supabase
      .from("clients")
      .select("id")
      .eq("archived", false);
    const allowedClientIds = (clientRows ?? []).map((c) => c.id);
    if (allowedClientIds.length === 0) return null;

    const admin = createAdminClient();
    const { data } = await admin
      .from("connected_meta_accounts")
      .select("client_id, platform, account_name, token_expires_at")
      .in("client_id", allowedClientIds)
      .order("token_expires_at", { ascending: true });
    accounts = (data ?? []) as AccountRow[];
    // Sessions Facebook ended early (e.g. a password change) — the expiry date
    // still looks fine, so these are caught from failed publishes instead.
    lostConns = await findLostMetaConnections(admin, allowedClientIds);
  } catch {
    return null;
  }

  if (accounts.length === 0) return null;

  const now = Date.now();
  const warnCutoff = now + WARN_DAYS * 24 * 60 * 60 * 1000;

  const lost: AccountRow[] = [];
  const expired: AccountRow[] = [];
  const expiringSoon: AccountRow[] = [];

  for (const acc of accounts) {
    if (lostConns.has(connectionKey(acc.client_id, acc.platform))) {
      lost.push(acc);
      continue;
    }
    if (!acc.token_expires_at) continue;
    const expiresMs = new Date(acc.token_expires_at).getTime();
    if (Number.isNaN(expiresMs)) continue;
    if (expiresMs < now) {
      expired.push(acc);
    } else if (expiresMs < warnCutoff) {
      expiringSoon.push(acc);
    }
  }

  if (lost.length === 0 && expired.length === 0 && expiringSoon.length === 0) return null;

  const urgent = lost.length + expired.length;

  const names = (rows: AccountRow[]) =>
    rows
      .map((r) => r.account_name || `${r.platform} (client ${r.client_id})`)
      .join(", ");

  return (
    <div
      style={{
        padding: "12px 16px",
        borderRadius: 12,
        background: urgent > 0 ? "#fef2f2" : "#fffbeb",
        border: `1px solid ${urgent > 0 ? "#fecaca" : "#fde68a"}`,
        display: "flex",
        flexDirection: "column",
        gap: 4,
      }}
    >
      <div
        style={{
          fontSize: 13,
          fontWeight: 600,
          color: urgent > 0 ? "#991b1b" : "#92400e",
        }}
      >
        {lost.length > 0
          ? `${lost.length} Meta connection${lost.length === 1 ? "" : "s"} lost`
          : expired.length > 0
          ? `${expired.length} Meta token${expired.length === 1 ? "" : "s"} expired`
          : `${expiringSoon.length} Meta token${expiringSoon.length === 1 ? "" : "s"} expiring within ${WARN_DAYS} days`}
      </div>
      {lost.length > 0 && (
        <div style={{ fontSize: 12, color: "#991b1b" }}>
          Connection lost: {names(lost)}. Facebook signed these out (usually
          because the password of the login that connected them changed), and
          posts are failing. Reconnect them, then re-save any failed posts to
          retry.
        </div>
      )}
      {expired.length > 0 && (
        <div style={{ fontSize: 12, color: "#991b1b" }}>
          Expired: {names(expired)}.
          Scheduled posts for these accounts will fail until you re-connect.
        </div>
      )}
      {expiringSoon.length > 0 && (
        <div style={{ fontSize: 12, color: "#92400e" }}>
          Expiring soon: {names(expiringSoon)}.
          Re-connect before they expire to avoid publish failures.
        </div>
      )}
      <TokenExpiryActions />
    </div>
  );
}
