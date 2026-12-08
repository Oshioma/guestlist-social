import { notFound } from "next/navigation";
import { getProject, loadFormContext } from "@/lib/video/server";
import ProjectForm from "../../../_components/ProjectForm";

export const dynamic = "force-dynamic";

export default async function EditVideoProject({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const [project, ctx] = await Promise.all([getProject(id), loadFormContext()]);
  if (!project) notFound();

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <h1 className="text-2xl font-semibold tracking-tight">Edit brief</h1>
      <ProjectForm {...ctx} project={project} />
    </div>
  );
}
