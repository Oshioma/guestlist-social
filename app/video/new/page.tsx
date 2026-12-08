import { loadFormContext } from "@/lib/video/server";
import ProjectForm from "../_components/ProjectForm";

export const dynamic = "force-dynamic";

export default async function NewVideoProject({
  searchParams,
}: {
  searchParams: Promise<{ client?: string }>;
}) {
  const sp = await searchParams;
  const ctx = await loadFormContext();
  const pre = Number(sp.client);
  const initialClientId = ctx.clients.some((c) => c.id === pre) ? pre : null;

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div>
        <h1 className="text-2xl font-semibold tracking-tight">New video project</h1>
        <p className="mt-1 text-sm text-zinc-500">Three quick sections. Everything you type is saved as you go.</p>
      </div>
      <ProjectForm {...ctx} initialClientId={initialClientId} />
    </div>
  );
}
