import Link from "next/link";
import { createClient } from "@/lib/supabase/server";
import { listClients } from "@/lib/video/server";
import { Card } from "../_components/ui";

export const dynamic = "force-dynamic";

export default async function VideoClients() {
  const supabase = await createClient();
  const [clients, { data: settings }, { data: assets }] = await Promise.all([
    listClients(),
    supabase.from("video_client_settings").select("client_id, tone"),
    supabase.from("video_assets").select("client_id"),
  ]);
  const styled = new Set(((settings ?? []) as { client_id: number; tone: string[] }[]).map((s) => s.client_id));
  const files = new Map<number, number>();
  for (const a of (assets ?? []) as { client_id: number }[]) files.set(a.client_id, (files.get(a.client_id) ?? 0) + 1);

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Clients</h1>
        <p className="mt-1 text-sm text-zinc-500">
          Each client&apos;s video style and footage library. Clients come from your main Guestlist client list.
        </p>
      </div>
      <Card className="divide-y divide-zinc-100 p-0">
        {clients.map((c) => (
          <Link key={c.id} href={`/video/clients/${c.id}`} className="flex items-center justify-between px-5 py-3 hover:bg-zinc-50">
            <span className="font-medium">{c.name}</span>
            <span className="text-xs text-zinc-500">
              {styled.has(c.id) ? "Style set" : "No style yet"} · {files.get(c.id) ?? 0} files
            </span>
          </Link>
        ))}
        {clients.length === 0 && <div className="px-5 py-8 text-center text-sm text-zinc-500">No clients yet.</div>}
      </Card>
    </div>
  );
}
