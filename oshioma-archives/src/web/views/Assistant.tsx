import { useEffect, useMemo, useState } from "react";
import type { Account, AutomationState, Settings, Summary } from "../../shared/types";
import { formatBytes } from "../../shared/units";
import { useDraft, usePoll } from "../hooks";
import { api } from "../api";
import { Chip, time, useToast } from "../components";
import { go } from "../App";

type AutomationInfo = AutomationState & { steps: string[]; requiredStatement: string; suggestedTest: Account | null };

export default function Assistant({ summary }: { summary: Summary | null }) {
  const [mode, setMode] = useState<"A" | "B">(() => (localStorage.getItem("oa-mode") as "A" | "B") || "A");
  const [settings] = usePoll<Settings & { archiveRoot: string }>("/api/settings", 0);
  const [accounts, , refreshAccounts] = usePoll<Account[]>("/api/accounts", 2500);
  const toast = useToast();
  useEffect(() => localStorage.setItem("oa-mode", mode), [mode]);

  const browser = summary?.browser;
  const launch = async () => {
    try {
      await api("/api/browser/launch", { body: {} });
      toast("Browser opened. Log in to WHM in that window.");
    } catch (e) {
      toast((e as Error).message, true);
    }
  };
  const closeB = async () => {
    await api("/api/browser/close", { body: {} }).catch(() => {});
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Backup assistant</h1>
          <p>One account at a time, through the normal WHM and cPanel screens.</p>
        </div>
        <div className="tabs">
          <button className={mode === "A" ? "on" : ""} onClick={() => setMode("A")}>Mode A · Assisted manual</button>
          <button className={mode === "B" ? "on" : ""} onClick={() => setMode("B")}>Mode B · Browser automation</button>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 16 }}>
        <div className="row">
          <div>
            <h2 style={{ margin: 0 }}>Visible browser</h2>
            <div className="sub">
              {browser?.open ? (
                <>Open · <span className="mono">{browser.url ?? ""}</span></>
              ) : (
                "Closed"
              )}
            </div>
          </div>
          <span className="spacer" />
          {!settings?.whmUrl && (
            <button className="btn small" onClick={() => go("settings")}>Set WHM address first →</button>
          )}
          {browser?.open ? (
            <>
              <button className="btn" onClick={() => api("/api/browser/show-whm", { body: {} }).catch((e) => toast(e.message, true))}>Bring WHM to front</button>
              <button className="btn" onClick={closeB}>Close browser</button>
            </>
          ) : (
            <button className="btn primary" onClick={launch}>Open browser</button>
          )}
        </div>
        {browser?.error && <div className="notice bad" style={{ marginTop: 10 }}>{browser.error}</div>}
        <p className="hint">
          <b>Using Safari for Mode A?</b> You don't need this browser at all: log in to WHM in Safari as usual and download each backup into your
          Downloads folder. The app picks it up from there. This built-in browser is only required for Mode B.
        </p>
        <p className="hint" style={{ marginBottom: 0 }}>
          🔒 You log in yourself. Oshioma Archives never asks for, reads or stores your password, and never exports cookies or session tokens. The
          browser session lives only in memory and is discarded when the window closes.
        </p>
      </div>

      {mode === "A" ? (
        <ModeA accounts={accounts ?? []} settings={settings} refresh={refreshAccounts} />
      ) : (
        <ModeB accounts={accounts ?? []} browserOpen={!!browser?.open} />
      )}
    </>
  );
}

// ------------------------------------------------------------------ Mode A

function ModeA({ accounts, settings, refresh }: { accounts: Account[]; settings: (Settings & { archiveRoot: string }) | null; refresh: () => void }) {
  const toast = useToast();
  const queue = useMemo(
    () =>
      accounts
        .filter((a) => !(a.verifyStatus === "verified" || a.verifyStatus === "warning") && a.backupStatus !== "skipped")
        .sort((a, b) => Number(a.suspended) - Number(b.suspended) || (a.diskUsedBytes ?? 0) - (b.diskUsedBytes ?? 0)),
    [accounts],
  );
  const [sel, setSel] = useDraft("modeA-current", { id: 0 });
  const current = accounts.find((a) => a.id === sel.id) ?? queue[0] ?? null;
  const done = accounts.filter((a) => a.verifyStatus === "verified" || a.verifyStatus === "warning").length;

  const act = async (action: string) => {
    if (!current) return;
    try {
      await api(`/api/accounts/${current.id}/action`, { body: { action } });
      refresh();
    } catch (e) {
      toast((e as Error).message, true);
    }
  };

  if (!accounts.length) return <div className="notice info">Import your WHM account list first.</div>;

  const st = current;
  const downloaded = st && (st.downloadStatus === "downloaded" || st.downloadStatus === "downloading");
  const verified = st && (st.verifyStatus === "verified" || st.verifyStatus === "warning");
  const started = st && st.backupStatus !== "pending";
  const steps = st
    ? [
        { text: <>In the browser, go to <b>WHM → Account Information → List Accounts</b>.</>, done: started },
        { text: <>Find <b className="mono">{st.username}</b> ({st.domain}) and click its <b>orange cPanel icon</b>.</>, done: started },
        { text: <>In cPanel, open <b>Files → Backup</b>.</>, done: started },
        { text: <>Click <b>Download a Full Account Backup</b>.</>, done: started && st.backupStatus !== "in_progress" },
        { text: <>Set <b>Backup Destination: Home Directory</b>, then click <b>Generate Backup</b>. Click it only once.</>, done: st.backupStatus === "generated" || downloaded },
        { text: <>Wait until <span className="mono">backup-…_{st.username}.tar.gz</span> appears as a link (refresh the page; large accounts take a while).</>, done: downloaded },
        { text: <>Click the link to download it into <span className="mono">{settings?.watchFolder}</span>.</>, done: downloaded },
        { text: <>The app detects the file, copies it into <i>Original Backups</i>, and verifies it.</>, done: verified },
      ]
    : [];
  const currentIdx = steps.findIndex((s) => !s.done);

  return (
    <div className="grid grid-2">
      <div className="card">
        <div className="row">
          <h2 style={{ margin: 0 }}>Current account</h2>
          <span className="spacer" />
          <span className="sub">{done}/{accounts.length} done</span>
        </div>
        {st ? (
          <>
            <div style={{ margin: "14px 0" }}>
              <div style={{ fontFamily: "var(--serif)", fontSize: 24, fontWeight: 600 }}>{st.domain}</div>
              <div className="row sub">
                <span className="mono">{st.username}</span> · {formatBytes(st.diskUsedBytes)}
                <button className="btn small ghost" onClick={() => navigator.clipboard?.writeText(st.username).then(() => toast("Username copied"))}>Copy username</button>
              </div>
              <div className="row" style={{ marginTop: 8 }}>
                <Chip status={st.backupStatus} />
                <Chip status={st.downloadStatus} />
                <Chip status={st.verifyStatus} />
              </div>
            </div>
            <ol className="steps">
              {steps.map((s, i) => (
                <li key={i} className={s.done ? "done" : i === currentIdx ? "current" : ""}>
                  <span>{s.text}</span>
                </li>
              ))}
            </ol>
            {st.lastError && <div className="notice bad" style={{ marginTop: 10 }}>{st.lastError}</div>}
            <div className="row" style={{ marginTop: 16 }}>
              {st.backupStatus === "pending" && <button className="btn primary" onClick={() => act("start_manual")}>I'm starting this account</button>}
              {st.backupStatus === "in_progress" && <button className="btn" onClick={() => act("mark_manual_done")}>I've generated and downloaded it</button>}
              {verified && queue[0] && (
                <button className="btn gold" onClick={() => setSel({ id: queue[0].id })}>Next account →</button>
              )}
              <span className="spacer" />
              <button className="btn small ghost" onClick={() => act("skip")}>Skip</button>
            </div>
            <p className="hint">
              Works in Safari: do these steps in Safari and let the backup download into your Downloads folder (the watch folder). Downloads made in the
              app's own browser window are also saved there automatically.
            </p>
          </>
        ) : (
          <div className="notice ok" style={{ marginTop: 12 }}>Every account is preserved and verified. 🎉 Generate a completion report next.</div>
        )}
      </div>

      <div className="card">
        <h2>Queue · smallest first</h2>
        <div style={{ maxHeight: 520, overflow: "auto" }}>
          {queue.map((a) => (
            <div
              key={a.id}
              className="row"
              style={{ padding: "8px 6px", borderBottom: "1px solid var(--line-2)", cursor: "pointer", background: current?.id === a.id ? "var(--gold-soft)" : undefined, borderRadius: 6 }}
              onClick={() => setSel({ id: a.id })}
            >
              <div>
                <div className="domain">{a.domain}</div>
                <div className="sub">{a.username} · {formatBytes(a.diskUsedBytes)}</div>
              </div>
              <span className="spacer" />
              {a.suspended && <Chip status="failed" label="Suspended" />}
              <Chip status={a.backupStatus} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ------------------------------------------------------------------ Mode B

function ModeB({ accounts, browserOpen }: { accounts: Account[]; browserOpen: boolean }) {
  const [info, , reload] = usePoll<AutomationInfo>("/api/automation", 1500);
  const [form, setForm, clearForm] = useDraft("automation-permission", { statement: "", reference: "", agreed: false });
  const [testId, setTestId] = useState<number | null>(null);
  const toast = useToast();

  if (!info) return null;
  const call = async (path: string, body: unknown = {}) => {
    try {
      await api(path, { body });
      reload();
    } catch (e) {
      toast((e as Error).message, true);
    }
  };

  if (!info.permissionConfirmed) {
    return (
      <div className="card" style={{ maxWidth: 760 }}>
        <h2>Browser automation is switched off</h2>
        <p>
          Mode B clicks through the same WHM and cPanel pages you would, one account at a time. Because some hosting providers restrict automated use
          of their control panels, it stays disabled until you confirm your provider permits it.
        </p>
        <ul className="hint">
          <li>Uses only the standard visible interface — no APIs, private endpoints or workarounds.</li>
          <li>Stops immediately on a CAPTCHA, an expired login or a permission error.</li>
          <li>Never changes passwords, quotas, DNS or settings, and never deletes anything on the server.</li>
          <li>Never clicks “Generate Backup” twice for the same account.</li>
          <li>Starts with one small test account; the rest unlock only after it downloads and verifies.</li>
        </ul>
        <label className="field" style={{ marginTop: 14 }}>
          Type this sentence to confirm: “{info.requiredStatement}”
          <input type="text" value={form.statement} onChange={(e) => setForm({ statement: e.target.value })} />
        </label>
        <label className="field" style={{ marginTop: 10 }}>
          Reference (optional) — e.g. support ticket number or date of HostGator's confirmation
          <input type="text" value={form.reference} onChange={(e) => setForm({ reference: e.target.value })} />
        </label>
        <label className="row" style={{ marginTop: 12, fontSize: 13 }}>
          <input type="checkbox" checked={form.agreed} onChange={(e) => setForm({ agreed: e.target.checked })} />
          I understand automation acts on my live hosting account and I will supervise it.
        </label>
        <div style={{ marginTop: 14 }}>
          <button
            className="btn primary"
            disabled={!form.agreed || form.statement.trim().toLowerCase() !== info.requiredStatement.toLowerCase()}
            onClick={async () => {
              await call("/api/automation/permission", { statement: form.statement, reference: form.reference });
              clearForm();
            }}
          >
            Enable browser automation
          </button>
        </div>
      </div>
    );
  }

  const suggested = info.suggestedTest;
  const chosenTest = testId ?? suggested?.id ?? null;
  const remaining = accounts.filter(
    (a) =>
      !(a.downloadStatus === "downloaded" && (a.verifyStatus === "verified" || a.verifyStatus === "warning")) &&
      a.backupStatus === "pending" &&
      !a.suspended,
  );
  const needsCheck = accounts.filter((a) => a.backupStatus === "needs_check" || a.backupStatus === "generation_started");
  const current = accounts.find((a) => a.id === info.currentAccountId);

  return (
    <div className="grid grid-2">
      <div className="stack">
        <div className="card">
          <div className="row">
            <h2 style={{ margin: 0 }}>{info.testPassed ? "Process accounts" : "Step 1 · Test with one small account"}</h2>
            <span className="spacer" />
            <Chip status="verified" label="Automation enabled" />
          </div>
          <p className="hint">
            Permission confirmed {info.permissionConfirmedAt ? time(info.permissionConfirmedAt) : ""}
            {info.permissionReference ? ` · ref ${info.permissionReference}` : ""}.{" "}
            <button className="btn small ghost" onClick={() => confirm("Disable browser automation?") && call("/api/automation/revoke")}>Disable</button>
          </p>
          {!browserOpen && <div className="notice warn">Open the browser above and log in to WHM first.</div>}

          {!info.testPassed ? (
            <>
              <p>Run the full sequence on one small account. It must download and verify successfully before the remaining accounts are offered.</p>
              <label className="field">
                Test account
                <select value={chosenTest ?? ""} onChange={(e) => setTestId(Number(e.target.value))}>
                  {remaining
                    .slice()
                    .sort((a, b) => (a.diskUsedBytes ?? 0) - (b.diskUsedBytes ?? 0))
                    .map((a) => (
                      <option key={a.id} value={a.id}>
                        {a.domain} ({a.username}) · {formatBytes(a.diskUsedBytes)}
                        {a.id === suggested?.id ? " — recommended" : ""}
                      </option>
                    ))}
                </select>
              </label>
              <div className="row" style={{ marginTop: 12 }}>
                <button className="btn gold" disabled={info.running || !browserOpen || !chosenTest} onClick={() => call("/api/automation/start", { accountIds: [chosenTest] })}>
                  Run test account
                </button>
              </div>
            </>
          ) : (
            <>
              <div className="notice ok" style={{ marginBottom: 12 }}>Test account passed: downloaded and verified.</div>
              <p>
                {remaining.length} account(s) remain ({formatBytes(remaining.reduce((s, a) => s + (a.diskUsedBytes ?? 0), 0))}). They will be processed one
                at a time; you can stop at any point.
              </p>
              <button
                className="btn gold"
                disabled={info.running || !browserOpen || remaining.length === 0}
                onClick={() =>
                  confirm(`Process ${remaining.length} remaining accounts one at a time?`) &&
                  call("/api/automation/start", { accountIds: remaining.sort((a, b) => (a.diskUsedBytes ?? 0) - (b.diskUsedBytes ?? 0)).map((a) => a.id) })
                }
              >
                Process remaining {remaining.length} accounts
              </button>
              <p className="hint">Suspended accounts and accounts needing a check are left out; handle them individually.</p>
            </>
          )}
        </div>

        {needsCheck.length > 0 && (
          <div className="card">
            <h2>Needs a check ({needsCheck.length})</h2>
            <p className="hint">
              A backup was started for these but completion wasn't confirmed. They are never regenerated automatically. “Download existing backup” only
              downloads a backup that cPanel already lists as finished.
            </p>
            {needsCheck.map((a) => (
              <div key={a.id} className="row" style={{ padding: "6px 0", borderBottom: "1px solid var(--line-2)" }}>
                <div>
                  <div className="domain">{a.domain}</div>
                  <div className="sub">{a.lastError}</div>
                </div>
                <span className="spacer" />
                <button className="btn small" disabled={info.running || !browserOpen} onClick={() => call("/api/automation/start", { accountIds: [a.id], downloadOnly: true })}>
                  Download existing backup
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <div className="row">
          <h2 style={{ margin: 0 }}>{info.running ? `Running · ${current?.domain ?? ""}` : "Live progress"}</h2>
          <span className="spacer" />
          {info.running && (
            <button className="btn danger" disabled={info.stopRequested} onClick={() => call("/api/automation/stop")}>
              {info.stopRequested ? "Stopping…" : "■ Stop"}
            </button>
          )}
        </div>
        {info.stoppedReason && !info.running && <div className="notice warn" style={{ marginTop: 10 }}>Last run stopped: {info.stoppedReason}</div>}
        <ol className="steps" style={{ marginTop: 10 }}>
          {info.steps.slice(1).map((s, i) => {
            const n = i + 1;
            return (
              <li key={n} className={info.running && n < info.currentStep ? "done" : info.running && n === info.currentStep ? "current" : ""}>
                <span>
                  {s}
                  {info.running && n === info.currentStep && info.stepLabel !== s && <div className="sub">{info.stepLabel}</div>}
                </span>
              </li>
            );
          })}
        </ol>
        {info.queue.length > 1 && <p className="sub">{info.queue.length - 1} more account(s) queued in this run.</p>}
        <h3>Log</h3>
        <ul className="feed">
          {info.log
            .slice()
            .reverse()
            .map((l, i) => (
              <li key={i}>
                <time>{time(l.at)}</time>
                <span className={l.level}>{l.message}</span>
              </li>
            ))}
        </ul>
      </div>
    </div>
  );
}
