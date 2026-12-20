import Link from "next/link";
import { listClients, listUploadLinks } from "@/lib/video/server";
import UploadLinks from "./UploadLinks";

export const dynamic = "force-dynamic";

export default async function UploadLinksPage() {
  const [links, clients] = await Promise.all([listUploadLinks(), listClients()]);
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <Link href="/video" className="text-base text-zinc-500 hover:text-zinc-900">
          ← Video
        </Link>
        <h1 className="mt-2 text-2xl font-semibold tracking-tight">Upload links</h1>
        <p className="mt-1 text-base text-zinc-600">
          Give someone a link and they can send footage without signing in. Each upload shows up in your Video list as a
          single video, and nothing is made until you approve its plan. They get their own private page to download the
          finished video.
        </p>
      </div>
      <UploadLinks links={links} clients={clients} />
    </div>
  );
}
