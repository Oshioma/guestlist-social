import Link from "next/link";
import { listClients } from "@/lib/video/server";
import SingleVideoForm from "../_components/SingleVideoForm";

export const dynamic = "force-dynamic";

export default async function MakeOneVideo({ searchParams }: { searchParams: Promise<{ client?: string }> }) {
  const sp = await searchParams;
  const clients = await listClients();
  const pre = Number(sp.client);
  const initialClientId = clients.some((c) => c.id === pre) ? pre : null;

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">Make one video</h1>
        <p className="mt-1 text-base text-zinc-500">
          Name it and drop in your footage. Need several reels or a detailed brief?{" "}
          <Link href="/video/new" className="underline">
            Start a full project
          </Link>
          .
        </p>
      </div>
      <SingleVideoForm clients={clients} initialClientId={initialClientId} />
    </div>
  );
}
