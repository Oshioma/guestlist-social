"use client";

// The project's GitHub repository: create one (pushes the starter website and
// project docs), link one the customer already has, or stop using it in Magic.
// The create/link forms auto-save drafts (useDraft) and clear on submit.

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useDraft } from "../../../../_components/useDraft";
import { createRepositoryAction, detachRepositoryAction, linkRepositoryAction } from "../../../../actions";

export type RepoView = {
  fullName: string;
  url: string;
  defaultBranch: string;
  private: boolean;
  status: string;
  linked: boolean;
  missing?: boolean;
  problem?: string | null;
  recentCommits?: { sha: string; message: string; author: string | null; date: string | null; url: string }[];
};

type Props = {
  projectId: string;
  defaultName: string;
  repo: RepoView | null;
  githubState: "unavailable" | "not_connected" | "needs_install" | "ready" | "broken";
  owners: string[];
  canWrite: boolean;
  hasPlan: boolean;
};

export function RepositoryPanel({ projectId, defaultName, repo, githubState, owners, canWrite, hasPlan }: Props) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<"create" | "link">("create");
  const create = useDraft(`repo-create:${projectId}`, { owner: owners[0] ?? "", name: defaultName });
  const link = useDraft(`repo-link:${projectId}`, { fullName: "" });

  if (repo) {
    const bad = repo.missing || repo.status === "error";
    return (
      <div>
        <div className="mg-spread" style={{ gap: 12 }}>
          <div>
            <a href={repo.url} target="_blank" rel="noreferrer" style={{ fontWeight: 600 }}>
              {repo.fullName}
            </a>
            <div className="mg-faint">
              {repo.private ? "Private" : "Public"} · branch <code>{repo.defaultBranch}</code>
              {repo.linked ? " · linked (Magic didn't change its code)" : ""}
            </div>
          </div>
          <span className={`mg-badge ${bad ? "bad" : repo.status === "active" ? "ok" : "warn"}`}>
            {repo.missing ? "Not found on GitHub" : repo.status === "creating" ? "Unfinished" : repo.status === "error" ? "Problem" : "Ready"}
          </span>
        </div>
        {(repo.problem || repo.missing) && (
          <p className="mg-faint" style={{ marginTop: 8, color: "var(--red)" }}>
            {repo.problem ?? "GitHub no longer shows this repository to Magic. It may have been deleted, or Magic's access to it was removed."}
          </p>
        )}
        {repo.recentCommits && repo.recentCommits.length > 0 && (
          <ul className="mg-list" style={{ marginTop: 10 }}>
            {repo.recentCommits.map((c) => (
              <li key={c.sha} className="mg-spread" style={{ gap: 12 }}>
                <span>
                  <a href={c.url} target="_blank" rel="noreferrer">
                    <code>{c.sha}</code>
                  </a>{" "}
                  {c.message}
                </span>
                <span className="mg-faint">{c.author ?? ""}</span>
              </li>
            ))}
          </ul>
        )}
        {error && (
          <p role="alert" className="mg-faint" style={{ marginTop: 8, color: "var(--red)" }}>
            {error}
          </p>
        )}
        {canWrite && (
          <div className="mg-row" style={{ gap: 8, marginTop: 12 }}>
            {repo.status === "creating" && !repo.linked && (
              <button
                type="button"
                className="mg-btn mg-btn-sm mg-btn-primary"
                disabled={pending}
                onClick={() =>
                  start(async () => {
                    setError(null);
                    const r = await createRepositoryAction(projectId, { name: repo.fullName.split("/")[1] ?? defaultName, owner: repo.fullName.split("/")[0] });
                    if (!r.ok) setError(r.error);
                    else router.refresh();
                  })
                }
              >
                {pending ? "Finishing…" : "Finish setting up"}
              </button>
            )}
            <button
              type="button"
              className="mg-btn mg-btn-sm"
              disabled={pending}
              onClick={() => {
                if (!confirm("Stop using this repository in Magic? Nothing on GitHub is changed or deleted.")) return;
                start(async () => {
                  setError(null);
                  const r = await detachRepositoryAction(projectId);
                  if (!r.ok) setError(r.error);
                  else router.refresh();
                });
              }}
            >
              Stop using in Magic
            </button>
          </div>
        )}
      </div>
    );
  }

  if (githubState === "unavailable") {
    return <p className="mg-faint">GitHub isn&apos;t switched on in Magic Setup yet. Nothing has been created.</p>;
  }
  if (githubState === "not_connected" || githubState === "broken") {
    return (
      <p className="mg-faint">
        {githubState === "broken" ? "Magic's access to GitHub has stopped working. " : "Connect GitHub first. "}
        <a href="/magic/connect">Go to Connections</a>
      </p>
    );
  }
  if (githubState === "needs_install") {
    return (
      <p className="mg-faint">
        One more step: install Magic Setup on your GitHub account.{" "}
        {canWrite && <a href={`/api/magic/oauth/github/start?mode=install&return_to=${encodeURIComponent(`/magic/projects/${projectId}/infrastructure`)}`}>Finish setup on GitHub</a>}
      </p>
    );
  }
  if (!canWrite) return <p className="mg-faint">No repository yet. A workspace owner or admin can create one.</p>;
  if (!hasPlan) return <p className="mg-faint">Finish the setup questions first, so Magic knows which starter to use.</p>;

  return (
    <div>
      <div className="mg-row" style={{ gap: 8, marginBottom: 12 }} role="tablist">
        <button type="button" className={`mg-btn mg-btn-sm ${mode === "create" ? "mg-btn-primary" : ""}`} onClick={() => setMode("create")}>
          Create a new repository
        </button>
        <button type="button" className={`mg-btn mg-btn-sm ${mode === "link" ? "mg-btn-primary" : ""}`} onClick={() => setMode("link")}>
          Use one I already have
        </button>
      </div>
      {(create.restored || link.restored) && <p className="mg-faint">We restored what you typed earlier.</p>}

      {mode === "create" ? (
        <form
          className="mg-stack"
          onSubmit={(e) => {
            e.preventDefault();
            start(async () => {
              setError(null);
              const r = await createRepositoryAction(projectId, { owner: create.values.owner, name: create.values.name });
              if (!r.ok) setError(r.error);
              else {
                create.clear();
                router.refresh();
              }
            });
          }}
        >
          <p className="mg-faint">
            Magic creates a <strong>private</strong> repository in your GitHub account and adds a starter website plus
            notes that help Claude work on it. It&apos;s free on GitHub.
          </p>
          {owners.length > 1 && (
            <div className="mg-field">
              <label htmlFor="repo-owner">GitHub account</label>
              <select id="repo-owner" className="mg-input" value={create.values.owner} onChange={(e) => create.set("owner", e.target.value)}>
                {owners.map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            </div>
          )}
          <div className="mg-field">
            <label htmlFor="repo-name">Repository name</label>
            <input
              id="repo-name"
              className="mg-input"
              value={create.values.name}
              maxLength={100}
              pattern="[A-Za-z0-9._\-]+"
              title="Letters, numbers, dots, dashes and underscores"
              onChange={(e) => create.set("name", e.target.value)}
              required
            />
          </div>
          <div>
            <button type="submit" className="mg-btn mg-btn-primary" disabled={pending}>
              {pending ? "Creating… (about 20 seconds)" : "Create repository"}
            </button>
          </div>
        </form>
      ) : (
        <form
          className="mg-stack"
          onSubmit={(e) => {
            e.preventDefault();
            start(async () => {
              setError(null);
              const r = await linkRepositoryAction(projectId, link.values.fullName);
              if (!r.ok) setError(r.error);
              else {
                link.clear();
                router.refresh();
              }
            });
          }}
        >
          <p className="mg-faint">Magic will use this repository but won&apos;t change its code. Magic Setup must be allowed to access it on GitHub.</p>
          <div className="mg-field">
            <label htmlFor="repo-full">Repository (owner/name)</label>
            <input
              id="repo-full"
              className="mg-input"
              placeholder="your-account/website"
              value={link.values.fullName}
              maxLength={150}
              onChange={(e) => link.set("fullName", e.target.value)}
              required
            />
          </div>
          <div>
            <button type="submit" className="mg-btn mg-btn-primary" disabled={pending}>
              {pending ? "Checking…" : "Use this repository"}
            </button>
          </div>
        </form>
      )}
      {error && (
        <p role="alert" className="mg-faint" style={{ marginTop: 8, color: "var(--red)" }}>
          {error}
        </p>
      )}
    </div>
  );
}
