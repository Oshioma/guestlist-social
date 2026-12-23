import { useState } from "react";
import { formatBytes } from "../../shared/units";
import { usePoll } from "../hooks";
import { api } from "../api";
import { useToast } from "../components";

type ReportFile = { name: string; sizeBytes: number; createdAt: string };

export default function Reports() {
  const [reports, , reload] = usePoll<ReportFile[]>("/api/reports", 0);
  const [busy, setBusy] = useState(false);
  const toast = useToast();

  const generate = async () => {
    setBusy(true);
    try {
      const r = await api<{ html: string }>("/api/reports", { body: {} });
      reload();
      window.open(`/api/reports/${r.html}`, "_blank", "noopener");
    } catch (e) {
      toast((e as Error).message, true);
    } finally {
      setBusy(false);
    }
  };

  const groups = new Map<string, ReportFile[]>();
  for (const r of reports ?? []) {
    const base = r.name.replace(/\.(html|csv|json)$/, "");
    groups.set(base, [...(groups.get(base) ?? []), r]);
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Reports</h1>
          <p>Completion reports are saved in the Reports folder as HTML (printable), CSV and JSON.</p>
        </div>
        <button className="btn gold" disabled={busy} onClick={generate}>
          {busy ? "Generating…" : "Generate completion report"}
        </button>
      </div>
      <div className="card" style={{ marginBottom: 16 }}>
        <h2>What's in the report</h2>
        <ul className="hint" style={{ marginTop: 0 }}>
          <li>Every account with its archive location, size, SHA-256, gzip/tar/checksum results and content inventory.</li>
          <li>Missing components (website, databases, email, configuration) and recovery status.</li>
          <li>A clear distinction between <b>archive integrity</b> and <b>tested restoration</b>.</li>
          <li>A pre-cancellation checklist: active email accounts, DNS dependencies on HostGator, and sites needing investigation.</li>
        </ul>
      </div>
      <div className="table-wrap">
        <table className="t">
          <thead>
            <tr><th>Report</th><th>Created</th><th>Files</th></tr>
          </thead>
          <tbody>
            {[...groups.entries()].map(([base, files]) => (
              <tr key={base} style={{ cursor: "default" }}>
                <td className="mono">{base}</td>
                <td>{new Date(files[0].createdAt).toLocaleString()}</td>
                <td className="row">
                  {files
                    .sort((a, b) => a.name.localeCompare(b.name))
                    .map((f) => (
                      <span key={f.name} className="row" style={{ gap: 4 }}>
                        {f.name.endsWith(".html") && (
                          <a className="btn small" href={`/api/reports/${f.name}`} target="_blank" rel="noopener noreferrer">View</a>
                        )}
                        <a className="btn small" href={`/api/reports/${f.name}?download=1`}>
                          ⇣ {f.name.split(".").pop()?.toUpperCase()} <span className="sub">{formatBytes(f.sizeBytes)}</span>
                        </a>
                      </span>
                    ))}
                </td>
              </tr>
            ))}
            {groups.size === 0 && (
              <tr><td colSpan={3} className="sub" style={{ textAlign: "center", padding: 30 }}>No reports yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
