import { useEffect, useState } from "react";
import type { Summary } from "../shared/types";
import { usePoll } from "./hooks";
import { ToastProvider } from "./components";
import Dashboard from "./views/Dashboard";
import Accounts from "./views/Accounts";
import ImportView from "./views/Import";
import Assistant from "./views/Assistant";
import Downloads from "./views/Downloads";
import Reports from "./views/Reports";
import SettingsView from "./views/Settings";

const ROUTES = [
  { id: "dashboard", label: "Dashboard", icon: "◐" },
  { id: "accounts", label: "Accounts", icon: "☰" },
  { id: "import", label: "Import accounts", icon: "⇪" },
  { id: "assistant", label: "Backup assistant", icon: "✦" },
  { id: "downloads", label: "Downloads & queue", icon: "⇣" },
  { id: "reports", label: "Reports", icon: "▤" },
  { id: "settings", label: "Settings", icon: "⚙" },
] as const;
type Route = (typeof ROUTES)[number]["id"];

function currentRoute(): Route {
  const h = window.location.hash.replace(/^#\/?/, "").split("?")[0];
  return (ROUTES.find((r) => r.id === h)?.id ?? "dashboard") as Route;
}

export function go(route: Route, query = "") {
  window.location.hash = `/${route}${query ? `?${query}` : ""}`;
}

export default function App() {
  const [route, setRoute] = useState<Route>(currentRoute);
  const [summary, , refresh] = usePoll<Summary>("/api/summary", 2000);

  useEffect(() => {
    const on = () => setRoute(currentRoute());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);

  const badges: Partial<Record<Route, number>> = {
    downloads: (summary?.unmatchedDownloads ?? 0) + (summary?.queuedJobs ?? 0) + (summary?.activeJob ? 1 : 0),
    assistant: summary?.needsCheck ?? 0,
  };

  return (
    <ToastProvider>
      <div className="layout">
        <aside className="sidebar">
          <div className="brand">
            <div className="brand-mark">O</div>
            <div className="brand-name">
              Oshioma Archives
              <small>Digital preservation</small>
            </div>
          </div>
          {ROUTES.map((r) => (
            <button key={r.id} className={`nav-item ${route === r.id ? "active" : ""}`} onClick={() => go(r.id)}>
              <span className="nav-icon">{r.icon}</span>
              {r.label}
              {!!badges[r.id] && <span className="nav-badge">{badges[r.id]}</span>}
            </button>
          ))}
          <div className="sidebar-foot">
            <div>
              <span className="dot" />
              Local only · no cloud · no telemetry
            </div>
            {summary && (
              <div style={{ marginTop: 6 }}>
                {summary.queuePaused ? "⏸ Processing paused" : summary.activeJob ? `⟳ ${summary.activeJob.label}` : "Idle"}
              </div>
            )}
          </div>
        </aside>
        <main className="main">
          {route === "dashboard" && <Dashboard summary={summary} refresh={refresh} />}
          {route === "accounts" && <Accounts />}
          {route === "import" && <ImportView />}
          {route === "assistant" && <Assistant summary={summary} />}
          {route === "downloads" && <Downloads summary={summary} refresh={refresh} />}
          {route === "reports" && <Reports />}
          {route === "settings" && <SettingsView />}
        </main>
      </div>
    </ToastProvider>
  );
}
