import { useEffect, useMemo, useState } from "react";
import type { Account, ArchiveRecord, EventEntry } from "../../shared/types";
import { formatBytes } from "../../shared/units";
import { usePoll } from "../hooks";
import { api } from "../api";
import { Chip, Empty, QuotaBar, time, useToast } from "../components";
import { go } from "../App";

type SortKey = "domain" | "created" | "size" | "username" | "status";
const FILTERS = [
  { id: "all", label: "All" },
  { id: "pending", label: "Pending" },
  { id: "verified", label: "Verified" },
  { id: "issues", label: "Needs attention" },
  { id: "quota", label: "Quota alerts" },
  { id: "suspended", label: "Suspended" },
] as const;

function initialFilter(): string {
  const q = new URLSearchParams(window.location.hash.split("?")[1] ?? "");
  return q.get("filter") ?? "all";
}

export default function Accounts() {
  const [accounts, , refresh] = usePoll<Account[]>("/api/accounts", 3000);
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "domain", dir: 1 });
  const [filter, setFilter] = useState(initialFilter);
  const [q, setQ] = useState("");
  const [selected, setSelected] = useState<number | null>(null);

  const rows = useMemo(() => {
    let r = [...(accounts ?? [])];
    const needle = q.trim().toLowerCase();
    if (needle) r = r.filter((a) => a.domain.includes(needle) || a.username.includes(needle) || (a.ip ?? "").includes(needle));
    if (filter === "pending") r = r.filter((a) => a.verifyStatus === "pending" && a.backupStatus !== "skipped");
    if (filter === "verified") r = r.filter((a) => a.verifyStatus === "verified" || a.verifyStatus === "warning");
    if (filter === "issues")
      r = r.filter((a) => a.verifyStatus === "failed" || a.verifyStatus === "warning" || a.backupStatus === "failed" || a.backupStatus === "needs_check" || a.downloadStatus === "failed");
    if (filter === "quota") r = r.filter((a) => a.quotaState === "near" || a.quotaState === "over");
    if (filter === "suspended") r = r.filter((a) => a.suspended);
    const val = (a: Account): string | number => {
      switch (sort.key) {
        case "created":
          return a.createdAt ?? "9999";
        case "size":
          return a.diskUsedBytes ?? -1;
        case "username":
          return a.username;
        case "status":
          return `${a.verifyStatus}${a.downloadStatus}${a.backupStatus}`;
        default:
          return a.domain;
      }
    };
    r.sort((a, b) => {
      const x = val(a);
      const y = val(b);
      return (x < y ? -1 : x > y ? 1 : 0) * sort.dir;
    });
    return r;
  }, [accounts, sort, filter, q]);

  const th = (key: SortKey, label: string) => (
    <th className="sortable" onClick={() => setSort((s) => ({ key, dir: s.key === key ? ((-s.dir) as 1 | -1) : key === "size" ? -1 : 1 }))}>
      {label} {sort.key === key ? (sort.dir === 1 ? "↑" : "↓") : ""}
    </th>
  );

  const totalShown = rows.reduce((s, a) => s + (a.diskUsedBytes ?? 0), 0);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Accounts</h1>
          <p>
            {rows.length} of {accounts?.length ?? 0} accounts · {formatBytes(totalShown)}
          </p>
        </div>
        <div className="row">
          <input type="search" placeholder="Search domain, user or IP…" value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 240 }} />
        </div>
      </div>
      <div className="row" style={{ marginBottom: 14 }}>
        <div className="tabs">
          {FILTERS.map((f) => (
            <button key={f.id} className={filter === f.id ? "on" : ""} onClick={() => setFilter(f.id)}>
              {f.label}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <span className="hint">Sort by clicking a column: date, size, domain…</span>
      </div>

      {accounts && accounts.length === 0 ? (
        <div className="card">
          <Empty title="No accounts yet">
            <button className="btn gold" onClick={() => go("import")}>
              Import WHM accounts
            </button>
          </Empty>
        </div>
      ) : (
        <div className="table-wrap">
          <table className="t">
            <thead>
              <tr>
                {th("domain", "Domain")}
                {th("username", "cPanel user")}
                <th>IP address</th>
                {th("created", "Created")}
                {th("size", "Storage used")}
                <th>Quota</th>
                <th>Suspended</th>
                {th("status", "Backup")}
                <th>Download</th>
                <th>Verification</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((a) => (
                <tr key={a.id} className={selected === a.id ? "selected" : ""} onClick={() => setSelected(a.id)}>
                  <td>
                    <div className="domain">
                      {a.domain} {a.isTest && <Chip status="info" label="Test" />}
                    </div>
                  </td>
                  <td className="mono">{a.username}</td>
                  <td className="mono">{a.ip ?? "—"}</td>
                  <td>{a.createdAt ?? <span className="sub">{a.createdRaw ?? "—"}</span>}</td>
                  <td>{formatBytes(a.diskUsedBytes)}</td>
                  <td>
                    <div className="row" style={{ gap: 6 }}>
                      <span className="sub">{a.diskQuotaBytes ? formatBytes(a.diskQuotaBytes) : ""}</span>
                      <QuotaBar a={a} />
                    </div>
                  </td>
                  <td>{a.suspended ? <Chip status="failed" label="Suspended" /> : <span className="sub">Active</span>}</td>
                  <td><Chip status={a.backupStatus} /></td>
                  <td><Chip status={a.downloadStatus} /></td>
                  <td><Chip status={a.verifyStatus} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {selected !== null && <AccountDrawer id={selected} onClose={() => setSelected(null)} onChange={refresh} />}
    </>
  );
}

export function AccountDrawer({ id, onClose, onChange }: { id: number; onClose: () => void; onChange: () => void }) {
  const [data, , reload] = usePoll<{ account: Account; archives: ArchiveRecord[]; events: EventEntry[] }>(`/api/accounts/${id}`, 2500);
  const toast = useToast();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  const act = async (action: string, extra: Record<string, unknown> = {}) => {
    try {
      await api(`/api/accounts/${id}/action`, { body: { action, ...extra } });
      reload();
      onChange();
      toast("Done");
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  if (!data) return null;
  const { account: a, archives, events } = data;
  const ar = archives[0];
  const inv = ar?.inventory;

  return (
    <>
      <div className="drawer-bg" onClick={onClose} />
      <aside className="drawer">
        <div className="row">
          <h2 className="drawer-title">{a.domain}</h2>
          <span className="spacer" />
          <button className="btn ghost" onClick={onClose}>✕</button>
        </div>
        <p className="sub" style={{ marginTop: 2 }}>
          {a.username} · {a.ip ?? "no IP"} · created {a.createdAt ?? a.createdRaw ?? "unknown"}
        </p>
        <div className="row" style={{ margin: "12px 0 18px" }}>
          <Chip status={a.backupStatus} />
          <Chip status={a.downloadStatus} />
          <Chip status={a.verifyStatus} />
          {a.suspended && <Chip status="failed" label="Suspended" />}
          {a.quotaState === "over" && <Chip status="failed" label="Over quota" />}
          {a.quotaState === "near" && <Chip status="warning" label="Near quota" />}
        </div>
        {a.lastError && <div className="notice bad" style={{ marginBottom: 14 }}>{a.lastError}</div>}
        {(a.backupStatus === "needs_check" || a.backupStatus === "generation_started") && (
          <div className="notice warn" style={{ marginBottom: 14 }}>
            A backup was started on the server but completion wasn't confirmed. It will not be regenerated automatically. Check cPanel → Backup
            yourself; if a backup is listed, use <strong>Download existing backup</strong> in the Backup assistant. If nothing is running, you can
            clear this flag.
            <div style={{ marginTop: 8 }}>
              <button
                className="btn small"
                onClick={() => {
                  if (confirm(`I have checked cPanel for ${a.domain} and no backup is running.`)) act("clear_needs_check", { confirm: true });
                }}
              >
                I've checked — clear flag
              </button>
            </div>
          </div>
        )}

        <div className="row" style={{ marginBottom: 18 }}>
          {ar && <button className="btn small" onClick={() => act("reverify")}>↻ Re-verify archive</button>}
          {ar && (ar.status === "verified" || ar.status === "warning") && (
            <button className="btn small" onClick={() => act("extract")}>⇲ Extract website safely</button>
          )}
          {(a.backupStatus === "failed" || a.downloadStatus === "failed") && (
            <button className="btn small" onClick={() => act("reset_failed")}>Retry (clear failure)</button>
          )}
          {ar && <button className="btn small" onClick={() => act("reveal")}>Show in Finder</button>}
          {a.backupStatus === "skipped" ? (
            <button className="btn small" onClick={() => act("unskip")}>Un-skip</button>
          ) : (
            a.verifyStatus === "pending" && <button className="btn small ghost" onClick={() => act("skip")}>Skip account</button>
          )}
        </div>

        <div className="card" style={{ marginBottom: 14 }}>
          <h2>Account</h2>
          <dl className="kv">
            <dt>Storage used</dt>
            <dd>{formatBytes(a.diskUsedBytes)}</dd>
            <dt>Quota</dt>
            <dd>{a.diskQuotaBytes ? formatBytes(a.diskQuotaBytes) : "Unlimited / unknown"}</dd>
            <dt>Plan</dt>
            <dd>{a.plan ?? "—"}</dd>
            <dt>Owner</dt>
            <dd>{a.owner ?? "—"}</dd>
          </dl>
        </div>

        {ar ? (
          <div className="card" style={{ marginBottom: 14 }}>
            <h2>Archive</h2>
            <dl className="kv">
              <dt>File</dt>
              <dd className="mono">{ar.relPath}</dd>
              <dt>Size</dt>
              <dd>
                {formatBytes(ar.sizeBytes)} {ar.uncompressedBytes ? `→ ${formatBytes(ar.uncompressedBytes)} uncompressed` : ""}
              </dd>
              <dt>SHA-256</dt>
              <dd className="mono">{ar.sha256 ?? "—"}</dd>
              <dt>Gzip integrity</dt>
              <dd>{ar.gzipOk === null ? "—" : ar.gzipOk ? "✔ OK" : "✘ Failed"}</dd>
              <dt>Tar readable</dt>
              <dd>{ar.tarOk === null ? "—" : ar.tarOk ? `✔ OK · ${ar.entryCount?.toLocaleString()} entries` : "✘ Failed"}</dd>
              <dt>Checksum vs copy</dt>
              <dd>{ar.checksumOk === null ? "—" : ar.checksumOk ? "✔ Matches" : "✘ Mismatch"}</dd>
              <dt>Restoration</dt>
              <dd className="sub">Not yet tested — integrity ≠ restoration</dd>
            </dl>
            {inv && (
              <>
                <h3>Contents</h3>
                <div className="comp">
                  <div className={inv.components.website ? "" : "absent"}>
                    <b>{inv.website.files.toLocaleString()}</b>website files
                  </div>
                  <div className={inv.components.databases ? "" : "absent"}>
                    <b>{inv.databases.length}</b>databases
                  </div>
                  <div className={inv.components.email ? "" : "absent"}>
                    <b>{inv.email.totalMessages.toLocaleString()}</b>emails
                  </div>
                  <div className={inv.components.config ? "" : "absent"}>
                    <b>{inv.config.files}</b>config files
                  </div>
                </div>
                {inv.techHints.length > 0 && (
                  <p style={{ marginTop: 10 }}>
                    {inv.techHints.map((t) => (
                      <span key={t} className="chip gold" style={{ marginRight: 6 }}>{t}</span>
                    ))}
                  </p>
                )}
                {inv.databases.length > 0 && <p className="sub">Databases: {inv.databases.map((d) => `${d.name} (${formatBytes(d.bytes)})`).join(", ")}</p>}
                {inv.email.accounts.length > 0 && <p className="sub">Email accounts: {inv.email.accounts.join(", ")}</p>}
                {(inv.domains.addon.length > 0 || inv.domains.parked.length > 0 || inv.domains.sub.length > 0) && (
                  <p className="sub">
                    Other domains: {[...inv.domains.addon, ...inv.domains.parked, ...inv.domains.sub].join(", ")}
                  </p>
                )}
              </>
            )}
            {ar.issues.length > 0 && (
              <>
                <h3>Findings</h3>
                {ar.issues.map((i, n) => (
                  <div className="issue" key={n}>
                    <Chip status={i.severity === "error" ? "failed" : i.severity === "warning" ? "warning" : "in_progress"} label={i.severity} />
                    <span>{i.message}</span>
                  </div>
                ))}
              </>
            )}
            {archives.length > 1 && <p className="hint">{archives.length - 1} older archive(s) also kept.</p>}
          </div>
        ) : (
          <div className="notice info" style={{ marginBottom: 14 }}>
            No archive yet. Download this account's full backup into your watch folder and it will be detected, stored and verified automatically.
          </div>
        )}

        <div className="card">
          <h2>History</h2>
          <ul className="feed">
            {events.map((e) => (
              <li key={e.id}>
                <time>{time(e.at)}</time>
                <span className={e.level}>{e.message}</span>
              </li>
            ))}
            {events.length === 0 && <li><span className="sub">No activity yet.</span></li>}
          </ul>
        </div>
      </aside>
    </>
  );
}
