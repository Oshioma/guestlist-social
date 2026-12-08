import Link from "next/link";
import { listExpiringOriginals, listProjects } from "@/lib/video/server";
import { formatDuration } from "@/lib/video/types";
import { Card, ProjectStatusPill, primaryBtn } from "./_components/ui";
import RetentionPrompt from "./_components/RetentionPrompt";

export const dynamic = "force-dynamic";

export default async function VideoHome() {
  const [projects, expiring] = await Promise.all([listProjects(), listExpiringOriginals()]);

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Video projects</h1>
          <p className="mt-1 text-sm text-zinc-500">
            Upload raw footage, describe what you want, get ready-to-post reels.
          </p>
        </div>
        <Link href="/video/new" className={primaryBtn}>
          + New project
        </Link>
      </div>

      {expiring.length > 0 && <RetentionPrompt assets={expiring} />}

      {projects.length === 0 ? (
        <Card className="py-14 text-center">
          <div className="mx-auto max-w-md space-y-4">
            <h2 className="text-lg font-semibold">Make your first reels</h2>
            <ol className="space-y-2 text-left text-sm text-zinc-600">
              <li><b className="text-zinc-900">1.</b> Pick a client and say what the videos should show.</li>
              <li><b className="text-zinc-900">2.</b> Drop in your raw footage.</li>
              <li><b className="text-zinc-900">3.</b> Review the reels, tweak, download.</li>
            </ol>
            <Link href="/video/new" className={primaryBtn}>
              Start a project
            </Link>
          </div>
        </Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {projects.map((p) => (
            <Link key={p.id} href={`/video/projects/${p.id}`} className="group">
              <Card className="h-full transition group-hover:border-zinc-400 group-hover:shadow-md">
                <div className="text-xs font-medium uppercase tracking-wide text-zinc-500">{p.client_name}</div>
                <div className="mt-1 line-clamp-2 text-base font-semibold">{p.name}</div>
                <div className="mt-4 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
                  <ProjectStatusPill status={p.status} />
                  <span>
                    {p.asset_count} file{p.asset_count === 1 ? "" : "s"}
                    {p.footage_s > 0 ? ` · ${formatDuration(p.footage_s)}` : ""}
                  </span>
                </div>
                <div className="mt-3 text-xs text-zinc-400">
                  Updated {new Date(p.updated_at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}
                </div>
              </Card>
            </Link>
          ))}
        </div>
      )}
    </div>
  );
}
