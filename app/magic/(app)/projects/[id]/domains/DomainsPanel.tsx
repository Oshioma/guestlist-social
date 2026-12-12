"use client";

// The website's domains: connect one you own, see exactly which DNS records
// to add (copy buttons), let Magic keep checking, remove an address, or search
// for a new domain and ask to buy it (goes to an approval screen; nothing is
// bought until a person approves).
//
// Both forms auto-save a draft (useDraft) and clear it on submit. Neither
// holds passwords or card details: payment is on the customer's Vercel account.

import { useEffect, useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useDraft } from "../../../../_components/useDraft";
import { CopyButton } from "../../../../_components/CopyButton";
import {
  checkDomainsAction,
  connectDomainAction,
  domainAvailabilityAction,
  removeDomainAction,
  requestDomainPurchaseAction,
} from "../../../../actions";
import type { Availability, DomainView, DomainsOverview } from "@/lib/magic/server/domains";

type Props = {
  projectId: string;
  initial: DomainsOverview;
  canWrite: boolean;
  vercelConnected: boolean;
  pendingPurchase: { id: string; summary: string } | null;
};

const STATE: Record<DomainView["state"], { label: string; tone: string }> = {
  connected: { label: "Connected", tone: "ok" },
  needs_records: { label: "Waiting for DNS records", tone: "warn" },
  needs_verification: { label: "Needs an ownership record", tone: "warn" },
  removed: { label: "Not on Vercel any more", tone: "bad" },
};

export function DomainsPanel({ projectId, initial, canWrite, vercelConnected, pendingPurchase }: Props) {
  const router = useRouter();
  const [ov, setOv] = useState(initial);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const [checkedAt, setCheckedAt] = useState<number | null>(null);

  const waiting = ov.domains.length > 0 && !ov.allLive;
  const openOrder = ov.orders.some((o) => o.status === "pending" || o.status === "unknown" || o.status === "submitting");

  // While anything is waiting for DNS or a purchase, look again every minute.
  useEffect(() => {
    if ((!waiting && !openOrder) || !canWrite) return;
    const t = setInterval(() => {
      checkDomainsAction(projectId).then((r) => {
        if (r.ok) {
          setOv(r.data);
          setCheckedAt(Date.now());
        }
      });
    }, 60_000);
    return () => clearInterval(t);
  }, [waiting, openOrder, canWrite, projectId]);

  const check = () =>
    start(async () => {
      setError(null);
      const r = await checkDomainsAction(projectId);
      if (r.ok) {
        setOv(r.data);
        setCheckedAt(Date.now());
        router.refresh();
      } else setError(r.error);
    });

  const remove = (hostname: string, redirects: string[]) => {
    const extra = redirects.length ? ` and ${redirects.join(", ")}` : "";
    if (!window.confirm(`Remove ${hostname}${extra} from this website?\n\nVisitors to ${hostname} will stop seeing your website. Your DNS records and the domain itself are not changed.`)) return;
    start(async () => {
      setError(null);
      const r = await removeDomainAction(projectId, hostname);
      if (r.ok) {
        setOv(r.data);
        router.refresh();
      } else setError(r.error);
    });
  };

  return (
    <div className="mg-stack">
      {error && <div className="mg-callout" style={{ borderColor: "var(--red)" }} role="alert">{error}</div>}

      {ov.domains.length > 0 ? (
        <section className="mg-panel">
          <div className="mg-panel-head">
            <h2>Your addresses</h2>
            <span className={`mg-badge ${ov.allLive ? "ok" : "warn"}`}>{ov.allLive ? "All working" : "Setting up"}</span>
          </div>
          <div className="mg-panel-pad mg-stack">
            {ov.domains.map((d) => (
              <DomainCard
                key={d.hostname}
                d={d}
                canWrite={canWrite}
                busy={pending}
                onRemove={() => remove(d.hostname, ov.domains.filter((x) => x.redirectTo === d.hostname).map((x) => x.hostname))}
              />
            ))}
            {canWrite && (
              <div className="mg-spread">
                <span className="mg-faint" style={{ fontSize: 13 }}>
                  {waiting ? "Magic checks every minute while this page is open, and in the background during setup." : "Everything is connected."}
                  {checkedAt ? ` Last checked ${new Date(checkedAt).toLocaleTimeString()}.` : ""}
                </span>
                <button type="button" className="mg-btn mg-btn-sm" onClick={check} disabled={pending}>
                  {pending ? "Checking…" : "Check again now"}
                </button>
              </div>
            )}
          </div>
        </section>
      ) : null}

      {canWrite && (
        <ConnectForm
          projectId={projectId}
          hostingReady={ov.hostingReady}
          hasDomains={ov.domains.length > 0}
          onDone={(next) => {
            setOv(next);
            router.refresh();
          }}
        />
      )}

      {ov.orders.length > 0 && (
        <section className="mg-panel">
          <div className="mg-panel-head">
            <h2>Domain purchases</h2>
          </div>
          <ul className="mg-list mg-panel-pad">
            {ov.orders.map((o) => (
              <li key={o.id} className="mg-spread">
                <span>
                  <strong>{o.domain}</strong> · ${o.price.toFixed(2)} for {o.years} year{o.years === 1 ? "" : "s"}
                  {o.error && <span className="mg-faint"> · {o.error}</span>}
                </span>
                <span className={`mg-badge ${o.status === "completed" ? "ok" : o.status === "failed" ? "bad" : "warn"}`}>
                  {o.status === "completed" ? "Registered" : o.status === "failed" ? "Didn't go through" : o.status === "unknown" ? "Checking with Vercel" : "Registering…"}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}

      {canWrite && (
        <BuyDomain projectId={projectId} vercelConnected={vercelConnected} pendingPurchase={pendingPurchase} />
      )}
    </div>
  );
}

function DomainCard({ d, canWrite, busy, onRemove }: { d: DomainView; canWrite: boolean; busy: boolean; onRemove: () => void }) {
  const s = STATE[d.state];
  const onVercel = d.workflow === "vercel_dns";
  return (
    <div className="mg-stack" style={{ borderTop: "1px solid var(--line)", paddingTop: 12 }}>
      <div className="mg-spread">
        <div>
          <strong>{d.hostname}</strong>{" "}
          <span className="mg-faint">{d.isCanonical ? "· main address" : d.redirectTo ? `· redirects to ${d.redirectTo}` : ""}</span>
        </div>
        <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <span className={`mg-badge ${s.tone}`}>{s.label}</span>
          {d.state === "connected" && <span className={`mg-badge ${d.sslStatus === "issued" ? "ok" : "warn"}`}>{d.sslStatus === "issued" ? "HTTPS on" : "HTTPS coming"}</span>}
        </span>
      </div>
      {d.lastError && <p style={{ margin: 0, color: "var(--red)", fontSize: 14 }}>{d.lastError}</p>}
      {d.instructions.length > 0 && (
        <div className="mg-stack" style={{ gap: 6 }}>
          <p className="mg-muted" style={{ margin: 0, fontSize: 14 }}>
            {onVercel
              ? "Magic is adding this record on Vercel for you:"
              : `Add ${d.instructions.length === 1 ? "this record" : "these records"} where your domain's DNS is managed${d.dnsProvider ? ` (${d.dnsProvider})` : ""}. Use exactly these values:`}
          </p>
          <div style={{ overflowX: "auto" }}>
            <table className="mg-table" style={{ fontSize: 14 }}>
              <thead>
                <tr>
                  <th>Type</th>
                  <th>Name / Host</th>
                  <th>Value / Points to</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {d.instructions.map((i, n) => (
                  <tr key={n}>
                    <td><code>{i.type}</code></td>
                    <td>
                      <code>{i.host}</code> <CopyButton value={i.host} />
                    </td>
                    <td style={{ wordBreak: "break-all" }}>
                      <code>{i.value}</code> <CopyButton value={i.value} />
                    </td>
                    <td className="mg-faint" style={{ fontSize: 13 }}>{i.purpose}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!onVercel && (
            <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>
              “@” means the domain itself; some providers want it left blank. If there&apos;s already an A or CNAME record with the same name, replace it
              (only if you&apos;re sure it isn&apos;t used for something else). Don&apos;t touch MX or other email records. Changes can take a few hours to show up.
            </p>
          )}
        </div>
      )}
      {canWrite && (d.isCanonical || !d.redirectTo) && (
        <button type="button" className="mg-btn mg-btn-sm" style={{ alignSelf: "flex-start" }} onClick={onRemove} disabled={busy}>
          Remove from website
        </button>
      )}
    </div>
  );
}

function ConnectForm({ projectId, hostingReady, hasDomains, onDone }: { projectId: string; hostingReady: boolean; hasDomains: boolean; onDone: (ov: DomainsOverview) => void }) {
  const draft = useDraft(`domain-connect:${projectId}`, { domain: "", prefer: "apex" });
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  if (!hostingReady) {
    return (
      <div className="mg-callout">
        Put the website on Vercel first (<a href={`/magic/projects/${projectId}/infrastructure`}>Infrastructure</a>), then come back to connect your domain.
      </div>
    );
  }

  return (
    <section className="mg-panel">
      <div className="mg-panel-head">
        <h2>{hasDomains ? "Connect another domain" : "Connect a domain you own"}</h2>
      </div>
      <form
        className="mg-panel-pad mg-stack"
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          start(async () => {
            const r = await connectDomainAction(projectId, draft.values.domain, draft.values.prefer === "www" ? "www" : "apex");
            if (r.ok) {
              draft.clear();
              draft.set("domain", "");
              onDone(r.data);
            } else setError(r.error);
          });
        }}
      >
        {draft.restored && <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>We kept what you typed last time.</p>}
        <div className="mg-field">
          <label htmlFor="dom-name">Domain</label>
          <input id="dom-name" className="mg-input" placeholder="mybakery.com" autoComplete="off" value={draft.values.domain} onChange={(e) => draft.set("domain", e.target.value)} maxLength={253} required />
        </div>
        <div className="mg-field">
          <label htmlFor="dom-prefer">Main address</label>
          <select id="dom-prefer" className="mg-input" value={draft.values.prefer} onChange={(e) => draft.set("prefer", e.target.value)}>
            <option value="apex">mybakery.com (www.mybakery.com redirects to it)</option>
            <option value="www">www.mybakery.com (mybakery.com redirects to it)</option>
          </select>
        </div>
        <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>
          Magic adds the domain to your Vercel project and shows you exactly which records to add. It never changes your existing DNS records or email settings.
        </p>
        {error && <p role="alert" style={{ margin: 0, color: "var(--red)" }}>{error}</p>}
        <button type="submit" className="mg-btn mg-btn-primary" disabled={pending || !draft.values.domain.trim()} style={{ alignSelf: "flex-start" }}>
          {pending ? "Connecting…" : "Connect domain"}
        </button>
      </form>
    </section>
  );
}

// ISO 3166-1 alpha-2 codes; names come from the browser (Intl.DisplayNames).
const COUNTRY_CODES =
  "AD AE AF AG AI AL AM AO AR AS AT AU AW AX AZ BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BW BY BZ CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GT GU GW GY HK HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW SA SB SC SD SE SG SH SI SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW".split(" ");

const EMPTY_CONTACT = { firstName: "", lastName: "", email: "", phone: "", companyName: "", address1: "", address2: "", city: "", state: "", zip: "", country: "", autoRenew: "yes" };

function BuyDomain({ projectId, vercelConnected, pendingPurchase }: { projectId: string; vercelConnected: boolean; pendingPurchase: { id: string; summary: string } | null }) {
  const router = useRouter();
  const search = useDraft(`domain-search:${projectId}`, { domain: "" });
  const contact = useDraft(`domain-contact:${projectId}`, EMPTY_CONTACT);
  const [result, setResult] = useState<Availability | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const countries = useMemo(() => {
    let names: Intl.DisplayNames | null = null;
    try {
      names = new Intl.DisplayNames(["en"], { type: "region" });
    } catch {
      names = null;
    }
    return COUNTRY_CODES.map((c) => ({ code: c, name: names?.of(c) ?? c })).sort((a, b) => a.name.localeCompare(b.name));
  }, []);

  if (pendingPurchase) {
    return (
      <div className="mg-callout">
        A domain purchase is waiting for approval: {pendingPurchase.summary}.{" "}
        <a href={`/magic/approvals/${pendingPurchase.id}`}>Review it</a>
      </div>
    );
  }

  const field = (key: keyof typeof EMPTY_CONTACT, label: string, opts: { type?: string; auto?: string; required?: boolean; placeholder?: string } = {}) => (
    <div className="mg-field">
      <label htmlFor={`buy-${key}`}>{label}{opts.required === false ? " (optional)" : ""}</label>
      <input
        id={`buy-${key}`}
        className="mg-input"
        type={opts.type ?? "text"}
        autoComplete={opts.auto}
        placeholder={opts.placeholder}
        value={contact.values[key]}
        onChange={(e) => contact.set(key, e.target.value)}
        required={opts.required !== false}
        maxLength={200}
      />
    </div>
  );

  return (
    <section className="mg-panel">
      <div className="mg-panel-head">
        <h2>Buy a new domain</h2>
      </div>
      <div className="mg-panel-pad mg-stack">
        {!vercelConnected ? (
          <p className="mg-muted" style={{ margin: 0 }}>
            Domains are bought on your own Vercel account. <a href="/magic/connect">Connect Vercel</a> first.
          </p>
        ) : (
          <>
            <form
              className="mg-stack"
              onSubmit={(e) => {
                e.preventDefault();
                setError(null);
                setResult(null);
                start(async () => {
                  const r = await domainAvailabilityAction(search.values.domain);
                  if (r.ok) setResult(r.data);
                  else setError(r.error);
                });
              }}
            >
              <div className="mg-field">
                <label htmlFor="buy-search">Domain you&apos;d like</label>
                <input id="buy-search" className="mg-input" placeholder="mybakery.com" autoComplete="off" value={search.values.domain} onChange={(e) => search.set("domain", e.target.value)} maxLength={253} required />
              </div>
              <button type="submit" className="mg-btn" disabled={pending || !search.values.domain.trim()} style={{ alignSelf: "flex-start" }}>
                {pending && !result ? "Checking…" : "Check availability"}
              </button>
            </form>

            {result && !result.available && <p style={{ margin: 0 }}>{result.note ?? `${result.domain} isn't available.`}</p>}
            {result && result.available && !result.canBuyHere && <p style={{ margin: 0 }}>{result.domain} is available. {result.note}</p>}
            {result && result.available && result.canBuyHere && result.price !== null && (
              <form
                className="mg-stack"
                onSubmit={(e) => {
                  e.preventDefault();
                  setError(null);
                  start(async () => {
                    const { autoRenew, ...details } = contact.values;
                    const r = await requestDomainPurchaseAction(projectId, { domain: result.domain, autoRenew: autoRenew !== "no", contact: details });
                    if (r.ok) {
                      contact.clear();
                      search.clear();
                      router.push(`/magic/approvals/${r.data.approvalId}`);
                    } else setError(r.error);
                  });
                }}
              >
                <div className="mg-callout">
                  <strong>{result.domain}</strong> is available: <strong>${result.price.toFixed(2)}</strong> for the first year
                  {result.renewalPrice ? `, then $${result.renewalPrice.toFixed(2)}/year` : ""}. It&apos;s charged to the payment method on your Vercel account.
                </div>
                <p className="mg-muted" style={{ margin: 0, fontSize: 14 }}>
                  Domain registries need the owner&apos;s real contact details. Next you&apos;ll see a summary to approve; nothing is bought until you approve it.
                </p>
                {contact.restored && <p className="mg-faint" style={{ margin: 0, fontSize: 13 }}>We kept the details you typed last time.</p>}
                <div className="mg-grid-2">
                  {field("firstName", "First name", { auto: "given-name" })}
                  {field("lastName", "Last name", { auto: "family-name" })}
                  {field("email", "Email", { type: "email", auto: "email" })}
                  {field("phone", "Phone (with country code)", { type: "tel", auto: "tel", placeholder: "+44 20 7946 0958" })}
                  {field("companyName", "Business name", { auto: "organization", required: false })}
                  {field("address1", "Street address", { auto: "address-line1" })}
                  {field("address2", "Address line 2", { auto: "address-line2", required: false })}
                  {field("city", "Town or city", { auto: "address-level2" })}
                  {field("state", "County, state or region", { auto: "address-level1" })}
                  {field("zip", "Postcode", { auto: "postal-code" })}
                  <div className="mg-field">
                    <label htmlFor="buy-country">Country</label>
                    <select id="buy-country" className="mg-input" value={contact.values.country} onChange={(e) => contact.set("country", e.target.value)} required autoComplete="country">
                      <option value="">Choose…</option>
                      {countries.map((c) => (
                        <option key={c.code} value={c.code}>{c.name}</option>
                      ))}
                    </select>
                  </div>
                  <div className="mg-field">
                    <label htmlFor="buy-renew">Renew automatically each year?</label>
                    <select id="buy-renew" className="mg-input" value={contact.values.autoRenew} onChange={(e) => contact.set("autoRenew", e.target.value)}>
                      <option value="yes">Yes (recommended, so you don&apos;t lose it)</option>
                      <option value="no">No, I&apos;ll renew it myself</option>
                    </select>
                  </div>
                </div>
                <button type="submit" className="mg-btn mg-btn-primary" disabled={pending} style={{ alignSelf: "flex-start" }}>
                  {pending ? "Preparing…" : "Review purchase"}
                </button>
              </form>
            )}
          </>
        )}
        {error && <p role="alert" style={{ margin: 0, color: "var(--red)" }}>{error}</p>}
      </div>
    </section>
  );
}
