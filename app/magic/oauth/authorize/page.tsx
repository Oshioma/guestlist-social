// OAuth consent screen: "Claude wants to connect to your Magic workspace".
//
// Claude sends the user here (authorization_endpoint in the metadata). We
// verify the client and its return address before showing anything, require a
// signed-in Magic user, and only issue a code when they press Approve.

import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getMagicUser, requireMagicContext } from "@/lib/magic/server/context";
import {
  AUTHORIZE_PATH,
  SCOPES,
  buildRedirect,
  grantableScopes,
  isClaudeRedirect,
  issuerUrl,
  parseScope,
  redirectHost,
} from "@/lib/magic/mcp/oauth";
import { Brand } from "../../_components/Brand";
import { approveConnection, denyConnection } from "./actions";
import { AUTHORIZE_FIELDS, checkRequest } from "./request";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Connect to Magic Setup", robots: { index: false } };

type SP = Record<string, string | string[] | undefined>;

function first(sp: SP, k: string): string | null {
  const v = sp[k];
  return typeof v === "string" ? v : Array.isArray(v) ? (v[0] ?? null) : null;
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="mg-auth">
      <header className="mg-container mg-land-nav">
        <Brand />
      </header>
      <main className="mg-container">
        <div className="mg-panel mg-auth-card" style={{ maxWidth: 480 }}>
          {children}
        </div>
      </main>
    </div>
  );
}

export default async function AuthorizePage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const checked = await checkRequest((k) => first(sp, k));

  if (checked.kind === "invalid") {
    return (
      <Shell>
        <h1>Can&apos;t connect</h1>
        <p className="mg-muted" style={{ marginTop: 8 }}>
          {checked.message} Go back to Claude and add the Magic Setup connector again.
        </p>
        <p style={{ marginTop: 20 }}>
          <a className="mg-btn" href="/magic/claude">
            How to connect Claude
          </a>
        </p>
      </Shell>
    );
  }
  if (checked.kind === "redirect_error") {
    redirect(
      buildRedirect(checked.redirectUri, {
        error: checked.error,
        error_description: checked.description,
        state: checked.state,
        iss: issuerUrl(checked.origin),
      })
    );
  }

  const query = new URLSearchParams();
  for (const f of AUTHORIZE_FIELDS) {
    const v = first(sp, f);
    if (v) query.set(f, v);
  }
  const here = `${AUTHORIZE_PATH}?${query.toString()}`;
  if (!(await getMagicUser())) redirect(`/magic/sign-in?next=${encodeURIComponent(here)}`);
  const ctx = await requireMagicContext(here);

  // Only the redirect host is verifiable. A self-chosen client name is shown
  // quoted and labelled, never as the heading, so an app can't pose as Claude.
  const claude = isClaudeRedirect(checked.params.redirectUri);
  const appName = claude ? "Claude" : "this app";
  const host = redirectHost(checked.params.redirectUri);
  const scopes = grantableScopes(parseScope(checked.params.scope), ctx.canWrite);

  return (
    <Shell>
      <h1>{claude ? "Connect Claude?" : "Connect an unverified app?"}</h1>
      <p className="mg-muted" style={{ marginTop: 8 }}>
        {claude ? <strong>Claude</strong> : <>An app calling itself “{checked.client.client_name}”</>} wants to use Magic
        Setup on your behalf in the workspace <strong>{ctx.accountName}</strong>.
      </p>

      {!claude && (
        <div className="mg-callout amber" style={{ marginTop: 16 }}>
          This app named itself “{checked.client.client_name}”. Magic can&apos;t confirm that name. It will send you back
          to <strong>{host}</strong>. Only approve it if you started this connection yourself.
        </div>
      )}

      <h2 style={{ fontSize: 15, marginTop: 20 }}>It will be able to</h2>
      <ul className="mg-list" style={{ marginTop: 8 }}>
        {scopes.map((s) => (
          <li key={s}>{SCOPES[s]}</li>
        ))}
      </ul>
      <p className="mg-faint" style={{ marginTop: 12 }}>
        It will never see your passwords, or the keys Magic keeps for GitHub, Vercel, Supabase or Resend. Anything that
        costs money or changes a live website still needs your approval. You can disconnect at any time in Settings.
      </p>
      {!ctx.canWrite && (
        <p className="mg-faint" style={{ marginTop: 8 }}>
          Your role in this workspace is view-only, so {appName} will be view-only too.
        </p>
      )}

      <form style={{ display: "flex", gap: 10, marginTop: 22, flexWrap: "wrap" }}>
        {AUTHORIZE_FIELDS.map((f) => {
          const v = first(sp, f);
          return v ? <input key={f} type="hidden" name={f} value={v} /> : null;
        })}
        <button type="submit" formAction={approveConnection} className="mg-btn mg-btn-primary">
          Approve
        </button>
        <button type="submit" formAction={denyConnection} className="mg-btn">
          Cancel
        </button>
      </form>
      <p className="mg-faint" style={{ marginTop: 16 }}>
        Signed in as {ctx.user.email}. Not you? Sign out from the Magic dashboard, then connect again.
      </p>
    </Shell>
  );
}
