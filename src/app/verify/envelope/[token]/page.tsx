import type { Metadata } from "next";

import { PublicDocumentShell } from "@/components/layout/public-document-shell";
import { EnvelopeVerificationResult } from "@/components/verify/envelope-verification-result";

export const metadata: Metadata = {
  description: "View a public SignuDoc envelope completion record.",
  title: "Envelope verification",
};

export default async function EnvelopeVerificationPage({
  params,
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  const query = await searchParams;
  const scope = new URLSearchParams();
  for (const key of ["envelopeId", "documentId"])
    if (query[key] !== undefined)
      scope.set(key, typeof query[key] === "string" ? query[key] : "");
  return (
    <PublicDocumentShell
      description="This page shows the public completion record. It does not publish signer contact details or the private audit history."
      title="Envelope verification"
    >
      <EnvelopeVerificationResult
        key={token + scope.toString()}
        token={token}
        query={scope.toString()}
      />
    </PublicDocumentShell>
  );
}
