import { listClients, listMusicTracks } from "@/lib/video/server";
import AutoRefresh from "../_components/AutoRefresh";
import MusicLibrary from "./MusicLibrary";

export const dynamic = "force-dynamic";

export default async function VideoMusic() {
  const [tracks, clients] = await Promise.all([
    listMusicTracks(undefined, { includeInactive: true, withUrls: true }),
    listClients(),
  ]);
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <AutoRefresh active={tracks.some((t) => t.status === "uploaded")} />
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Music</h1>
        <p className="mt-1 text-sm text-zinc-500">
          Tracks you have the rights to use. Each one is listened to automatically so reels can be cut to the beat.
        </p>
      </div>
      <MusicLibrary tracks={tracks} clients={clients} />
    </div>
  );
}
