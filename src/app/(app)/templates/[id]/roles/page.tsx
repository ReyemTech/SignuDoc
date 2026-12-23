import { notFound } from "next/navigation";

import { TemplateRolesShell } from "@/components/templates/template-roles-shell";
import { getAuthSession } from "@/lib/auth/server";
import { getDb } from "@/lib/db/connection";
import { readStoredSettings } from "@/lib/settings";
import { getMaxSignersPerEnvelope } from "@/lib/signer-limit";
import { getTemplateRolesDataForUser } from "@/lib/template-editing";

type TemplateRolesPageProps = {
  params: Promise<{
    id: string;
  }>;
};

export default async function TemplateRolesPage({
  params,
}: TemplateRolesPageProps) {
  const { id } = await params;
  let template: Awaited<ReturnType<typeof getTemplateRolesDataForUser>> = null;
  let part11Mode = false;
  let initialState: "error" | undefined;

  try {
    const session = await getAuthSession();

    // Its owner's only, like the rest of setting a template up.
    template = session
      ? await getTemplateRolesDataForUser(session.user.id, id, getDb())
      : null;
    part11Mode = (await readStoredSettings(getDb()))?.part11Mode ?? false;
  } catch {
    initialState = "error";
  }

  if (!initialState && !template) {
    notFound();
  }

  return (
    <TemplateRolesShell
      initialState={initialState}
      key={id}
      maxSigners={getMaxSignersPerEnvelope()}
      part11Mode={part11Mode}
      template={template ?? undefined}
    />
  );
}
