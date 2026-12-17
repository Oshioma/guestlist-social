import { useEffect, useState } from "react";
import type { Settings } from "../../shared/types";
import { useDraft } from "../hooks";
import { api } from "../api";
import { useToast } from "../components";

type ServerSettings = Settings & { archiveRoot: string; version: string };

export default function SettingsView() {
  const [server, setServer] = useState<ServerSettings | null>(null);
  // Unsaved edits are kept as a draft so a refresh doesn't lose them. (No secrets live here.)
  const [draft, setDraft, clearDraft, restored] = useDraft<Partial<Settings>>("settings", {});
  const toast = useToast();

  useEffect(() => {
    api<ServerSettings>("/api/settings").then(setServer).catch((e) => toast(e.message, true));
  }, [toast]);

  if (!server) return null;
  const v = { ...server, ...draft };
  const dirty = Object.keys(draft).length > 0;

  const save = async () => {
    try {
      const next = await api<Settings>("/api/settings", { method: "PUT", body: v });
      setServer({ ...server, ...next });
      clearDraft();
      toast("Settings saved.");
    } catch (e) {
      toast((e as Error).message, true);
    }
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Settings</h1>
          <p>Oshioma Archives {server.version} · everything stays on this Mac.</p>
        </div>
        <div className="row">
          {dirty && restored && <span className="draft-note">✓ Unsaved changes restored</span>}
          {dirty && <button className="btn" onClick={clearDraft}>Discard</button>}
          <button className="btn primary" disabled={!dirty} onClick={save}>Save settings</button>
        </div>
      </div>
      <div className="grid grid-2">
        <div className="card stack">
          <h2 style={{ margin: 0 }}>Hosting</h2>
          <label className="field">
            WHM address
            <input type="url" placeholder="https://gator1234.hostgator.com:2087" value={v.whmUrl} onChange={(e) => setDraft({ whmUrl: e.target.value })} />
            <span className="hint">The login page address you normally use for WHM. Only the address is stored — never a username or password.</span>
          </label>
          <label className="field">
            Backup wait limit (minutes)
            <input type="number" min={10} value={v.backupTimeoutMinutes} onChange={(e) => setDraft({ backupTimeoutMinutes: Number(e.target.value) })} />
            <span className="hint">How long automation waits for cPanel to finish generating a backup before stopping for you to check.</span>
          </label>
        </div>
        <div className="card stack">
          <h2 style={{ margin: 0 }}>Files</h2>
          <label className="field">
            Archive folder
            <input type="text" value={server.archiveRoot} disabled />
            <span className="hint">Change by starting the app with OA_ROOT=/path/to/folder.</span>
          </label>
          <label className="field">
            Watch folder for downloads
            <input type="text" value={v.watchFolder} onChange={(e) => setDraft({ watchFolder: e.target.value })} />
          </label>
          <label className="field">
            When a download is detected
            <select value={v.copyMode} onChange={(e) => setDraft({ copyMode: e.target.value as Settings["copyMode"] })}>
              <option value="copy">Copy it into Original Backups (leave the download where it is)</option>
              <option value="move">Move it into Original Backups (saves disk space)</option>
            </select>
          </label>
        </div>
        <div className="card stack">
          <h2 style={{ margin: 0 }}>Safety limits</h2>
          <label className="field">
            Maximum uncompressed size per archive (GiB)
            <input type="number" min={1} value={v.maxUncompressedGiB} onChange={(e) => setDraft({ maxUncompressedGiB: Number(e.target.value) })} />
          </label>
          <label className="field">
            Maximum entries per archive
            <input type="number" min={1000} value={v.maxEntries} onChange={(e) => setDraft({ maxEntries: Number(e.target.value) })} />
            <span className="hint">Protects against decompression bombs. Archives over these limits stop and are reported, never extracted.</span>
          </label>
        </div>
      </div>
    </>
  );
}
