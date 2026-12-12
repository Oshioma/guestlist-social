import Link from "next/link";
import { notFound } from "next/navigation";
import {
  getBrandKit,
  getClient,
  getClientVideoSettings,
  listClientAssets,
  listContentPillars,
} from "@/lib/video/server";
import { Card, primaryBtn } from "../../_components/ui";
import AssetGrid from "../../projects/[id]/AssetGrid";
import ClientStyleForm from "./ClientStyleForm";
import BrandKitForm from "./BrandKitForm";

export const dynamic = "force-dynamic";

export default async function VideoClientPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const clientId = Number(id);
  if (!Number.isInteger(clientId) || clientId <= 0) notFound();
  const client = await getClient(clientId);
  if (!client) notFound();

  const [settings, pillars, assets, kit] = await Promise.all([
    getClientVideoSettings(clientId),
    listContentPillars(clientId),
    listClientAssets(clientId),
    getBrandKit(clientId),
  ]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <Link href="/video/clients" className="text-xs font-medium uppercase tracking-wide text-zinc-500 hover:text-zinc-900">
            Clients
          </Link>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight">{client.name}</h1>
        </div>
        <Link href={`/video/new?client=${clientId}`} className={primaryBtn}>
          + New project
        </Link>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="space-y-6 lg:col-span-2">
          <ClientStyleForm settings={settings} />
          <BrandKitForm kit={kit} />
        </div>
        <div className="space-y-6">
          <Card className="space-y-2">
            <h2 className="text-base font-semibold">Content pillars</h2>
            {pillars.length ? (
              <ul className="flex flex-wrap gap-2">
                {pillars.map((p) => (
                  <li key={p} className="rounded-full bg-zinc-100 px-3 py-1 text-sm">{p}</li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-zinc-500">None yet.</p>
            )}
            <p className="text-xs text-zinc-500">Shared with the rest of Guestlist — edit them on the Pillars page.</p>
          </Card>
        </div>
      </div>

      <Card className="space-y-4">
        <h2 className="text-base font-semibold">Footage library</h2>
        {assets.length ? (
          <AssetGrid assets={assets} jobs={[]} />
        ) : (
          <p className="text-sm text-zinc-500">No footage uploaded for this client yet.</p>
        )}
      </Card>
    </div>
  );
}
