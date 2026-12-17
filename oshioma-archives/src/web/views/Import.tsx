import { useState } from "react";
import type { ImportPreview } from "../../shared/types";
import { formatBytes, quotaState } from "../../shared/units";
import { useDraft } from "../hooks";
import { api } from "../api";
import { Chip, useToast } from "../components";
import { go } from "../App";

const FIELD_LABELS: Record<string, string> = {
  domain: "Domain",
  username: "cPanel username",
  ip: "IP address",
  created: "Creation date",
  diskUsed: "Storage used",
  quota: "Storage quota",
  suspended: "Suspended",
  plan: "Package",
  owner: "Owner",
};

export default function ImportView() {
  // The pasted/loaded CSV is kept as a draft so a refresh never loses it.
  const [draft, setDraft, clearDraft, restored] = useDraft("import-csv", { csv: "", fileName: "" });
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [over, setOver] = useState(false);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  const loadFile = async (file: File) => {
    if (file.size > 20 * 1024 * 1024) return toast("That file is too large for an account list.", true);
    const text = await file.text();
    setDraft({ csv: text, fileName: file.name });
    await runPreview(text);
  };

  const runPreview = async (csv = draft.csv) => {
    setBusy(true);
    try {
      setPreview(await api<ImportPreview>("/api/import/preview", { body: { csv } }));
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };

  const commit = async () => {
    setBusy(true);
    try {
      const r = await api<{ inserted: number; updated: number }>("/api/import/commit", { body: { csv: draft.csv } });
      clearDraft();
      setPreview(null);
      toast(`Imported: ${r.inserted} new, ${r.updated} updated.`);
      go("accounts");
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };

  const rows = preview?.rows ?? [];
  const total = rows.reduce((s, r) => s + (r.diskUsedBytes ?? 0), 0);
  const near = rows.filter((r) => quotaState(r.diskUsedBytes, r.diskQuotaBytes) === "near").length;
  const overQ = rows.filter((r) => quotaState(r.diskUsedBytes, r.diskQuotaBytes) === "over").length;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Import accounts</h1>
          <p>Load the CSV exported from WHM → List Accounts. Re-importing updates details and never resets backup progress.</p>
        </div>
      </div>
      <div className="grid grid-2">
        <div className="card">
          <h2>1 · Choose the CSV</h2>
          <label
            className={`dropzone ${over ? "over" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setOver(true);
            }}
            onDragLeave={() => setOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setOver(false);
              const f = e.dataTransfer.files[0];
              if (f) void loadFile(f);
            }}
          >
            <input type="file" accept=".csv,text/csv,text/plain" hidden onChange={(e) => e.target.files?.[0] && loadFile(e.target.files[0])} />
            <div style={{ fontSize: 28 }}>⇪</div>
            <strong>Drop the WHM CSV here</strong> or click to choose a file
            {draft.fileName && <div className="sub" style={{ marginTop: 6 }}>Loaded: {draft.fileName}</div>}
          </label>
          <h3>…or paste it</h3>
          <textarea
            value={draft.csv}
            placeholder={"Domain,IP Address,Username,Setup Date,Disk Used,Quota,Suspended\nexample.com,192.0.2.10,example,Jan 14 2006,120M,1000M,0"}
            onChange={(e) => setDraft({ csv: e.target.value })}
          />
          <div className="row" style={{ marginTop: 10 }}>
            {restored && draft.csv && <span className="draft-note">✓ Draft restored</span>}
            <span className="spacer" />
            <button className="btn primary" disabled={!draft.csv.trim() || busy} onClick={() => runPreview()}>
              Preview import
            </button>
          </div>
          <p className="hint">
            Recognised columns include Domain, User/Username, IP, Setup Date/Start Date, Disk Used, Quota/Disk Limit, Suspended, Plan, Owner. Sizes like
            “120M”, “1.5 GB” or “unlimited” are understood.
          </p>
        </div>

        <div className="card">
          <h2>2 · Check and import</h2>
          {!preview && <p className="sub">The preview appears here.</p>}
          {preview && (
            <>
              {preview.errors.map((e) => (
                <div key={e} className="notice bad" style={{ marginBottom: 8 }}>{e}</div>
              ))}
              {rows.length > 0 && (
                <>
                  <div className="row" style={{ marginBottom: 12 }}>
                    <Chip status="verified" label={`${rows.length} accounts`} />
                    <Chip status="in_progress" label={`${formatBytes(total)} total`} />
                    {overQ > 0 && <Chip status="failed" label={`${overQ} over quota`} />}
                    {near > 0 && <Chip status="warning" label={`${near} near quota`} />}
                  </div>
                  <h3>Column mapping</h3>
                  <dl className="kv">
                    {Object.entries(preview.mapping).map(([field, header]) => (
                      <div key={field} style={{ display: "contents" }}>
                        <dt>{FIELD_LABELS[field] ?? field}</dt>
                        <dd>{header ? <span className="mono">{header}</span> : <span className="sub">not found</span>}</dd>
                      </div>
                    ))}
                  </dl>
                  {preview.unmappedHeaders.length > 0 && <p className="hint">Ignored columns: {preview.unmappedHeaders.join(", ")}</p>}
                </>
              )}
              {preview.warnings.length > 0 && (
                <details style={{ margin: "10px 0" }}>
                  <summary className="sub">{preview.warnings.length} warning(s)</summary>
                  <ul className="hint">{preview.warnings.slice(0, 100).map((w) => <li key={w}>{w}</li>)}</ul>
                </details>
              )}
              {rows.length > 0 && (
                <>
                  <div className="table-wrap" style={{ maxHeight: 260, margin: "10px 0" }}>
                    <table className="t">
                      <thead>
                        <tr><th>Domain</th><th>User</th><th>Created</th><th>Used</th><th>Quota</th></tr>
                      </thead>
                      <tbody>
                        {rows.slice(0, 200).map((r) => (
                          <tr key={r.username}>
                            <td>{r.domain} {r.suspended && <Chip status="failed" label="Suspended" />}</td>
                            <td className="mono">{r.username}</td>
                            <td>{r.createdAt ?? r.createdRaw ?? "—"}</td>
                            <td>{formatBytes(r.diskUsedBytes)}</td>
                            <td>{r.diskQuotaBytes ? formatBytes(r.diskQuotaBytes) : "∞"}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <button className="btn gold" disabled={busy || preview.errors.length > 0} onClick={commit}>
                    Import {rows.length} accounts
                  </button>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </>
  );
}
