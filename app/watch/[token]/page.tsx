import type { Metadata } from "next";
import { getUploadResult } from "@/lib/video/uploadLinks";
import WatchRefresh from "./WatchRefresh";
import { PHONE_MAX } from "@/app/video/_components/phoneSize";

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "Your video", robots: { index: false, follow: false } };

const STAGE: Record<string, { title: string; body: string }> = {
  receiving: { title: "We've got your footage", body: "We're getting your clips ready. This usually takes a few minutes." },
  planning: { title: "Your video is being planned", body: "Our team is checking the plan for your video. Once it's approved it gets made." },
  making: { title: "Your video is being made", body: "Nearly there. This page updates by itself." },
  problem: { title: "Something needs a look", body: "There was a problem with your video. Our team can see it and will sort it out." },
};

// The uploader's private page for one upload link upload. The token is the key.
export default async function WatchVideo({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const r = await getUploadResult(token);

  return (
    <main className="min-h-screen bg-zinc-50 px-4 py-10 text-zinc-900">
      <div className="mx-auto max-w-xl space-y-6">
        {!r ? (
          <div className="rounded-2xl border border-zinc-200 bg-white p-8 text-center">
            <h1 className="text-2xl font-semibold">Video not found</h1>
            <p className="mt-2 text-lg text-zinc-600">Check the link is complete, or ask the person who shared the upload link.</p>
          </div>
        ) : (
          <>
            <div>
              {r.client_name && <p className="text-base font-medium uppercase tracking-wide text-zinc-500">{r.client_name}</p>}
              <h1 className="mt-1 text-3xl font-semibold tracking-tight">{r.name}</h1>
            </div>
            {r.stage === "ready" && r.play_url ? (
              <div className="space-y-4 rounded-2xl border border-zinc-200 bg-white p-5">
                <p className="text-lg font-medium text-emerald-700">Your video is ready</p>
                <video
                  src={r.play_url}
                  poster={r.poster_url ?? undefined}
                  controls
                  playsInline
                  className="mx-auto h-auto w-full rounded-xl bg-black"
                  style={PHONE_MAX}
                />
                {r.download_url && (
                  <a
                    href={r.download_url}
                    className="block w-full rounded-xl bg-zinc-900 px-5 py-3.5 text-center text-lg font-semibold text-white hover:bg-zinc-700"
                  >
                    Download video
                  </a>
                )}
              </div>
            ) : (
              <div className="space-y-2 rounded-2xl border border-zinc-200 bg-white p-6">
                <p className="text-xl font-semibold">{STAGE[r.stage]?.title}</p>
                <p className="text-lg text-zinc-600">{STAGE[r.stage]?.body}</p>
                <p className="text-base text-zinc-500">
                  {r.files} clip{r.files === 1 ? "" : "s"} received. Bookmark this page to check back.
                </p>
                <WatchRefresh />
              </div>
            )}
          </>
        )}
      </div>
    </main>
  );
}
