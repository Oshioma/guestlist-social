import Link from "next/link";
import { listExpiringOriginals, listProjects } from "@/lib/video/server";
import { formatDuration } from "@/lib/video/types";
import { Card, Pill, ProjectStatusPill, primaryBtn, secondaryBtn } from "./_components/ui";
import RetentionPrompt from "./_components/RetentionPrompt";

export const dynamic = "force-dynamic";

export default async function VideoHome() {
  const [projects, expiring] = await Promise.all([listProjects(), listExpiringOriginals()]);

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">Video</h1>
          <p className="mt-1 text-sm text-zinc-500">
            Make one quick video, or a full project with several reels.
          </p>
        </div>
        <Link href="/video/links" className={`${secondaryBtn} text-base`}>
          Upload links
        </Link>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <Link href="/video/one" className="group">
          <Card className="h-full transition group-hover:border-zinc-400 group-hover:shadow-md">
            <div className="text-xl font-semibold">Make one video</div>
            <p className="mt-2 text-base text-zinc-600">
              Name it and upload your footage. The AI plans one video, you check it, and it&apos;s made.
            </p>
            <span className={`${primaryBtn} mt-4 text-base`}>Make one video</span>
          </Card>
        </Link>
        <Link href="/video/new" className="group">
          <Card className="h-full transition group-hover:border-zinc-400 group-hover:shadow-md">
            <div className="text-xl font-semibold">Make a project</div>
            <p className="mt-2 text-base text-zinc-600">
              Write a brief, choose a style, and get several reels from a batch of footage.
            </p>
            <span className={`${secondaryBtn} mt-4 text-base`}>+ New project</span>
          </Card>
        </Link>
      </div>

      {expiring.length > 0 && <RetentionPrompt assets={expiring} />}

      {projects.length > 0 && (
        <h2 className="text-lg font-semibold">Your videos and projects</h2>
      )}
      {projects.length > 0 && (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {projects.map((p) => (
            <Link
              key={p.id}
              href={p.made_reel_id ? `/video/projects/${p.id}/reels/${p.made_reel_id}` : `/video/projects/${p.id}`}
              className="group"
            >
              <Card className="h-full transition group-hover:border-zinc-400 group-hover:shadow-md">
                <div className="text-xs font-medium uppercase tracking-wide text-zinc-500">{p.client_name}</div>
                <div className="mt-1 line-clamp-2 text-base font-semibold">{p.name}</div>
                <div className="mt-4 flex flex-wrap items-center gap-2 text-xs text-zinc-500">
                  {p.kind === "single" && <Pill tone="amber">Single video</Pill>}
                  {p.upload_link_id && <Pill tone="blue">Sent by link</Pill>}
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
