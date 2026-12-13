import { listStylePresets } from "@/lib/video/server";
import StylesManager from "./StylesManager";

export const dynamic = "force-dynamic";

export default async function VideoStyles() {
  const presets = await listStylePresets(true, true);
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Styles &amp; trends</h1>
        <p className="mt-1 text-sm text-zinc-500">
          The styles offered when making reels. Add a trend when you spot one; hide it when it&apos;s over.
        </p>
      </div>
      <StylesManager presets={presets} />
    </div>
  );
}
