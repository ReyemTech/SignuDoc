import { signerCompletionState } from "@/lib/downloads";
import { SigningDoneShell } from "@/components/signing/signing-done-shell";

// Where an embedded signer lands after signing. The page that frames it was
// told already (signudoc:signed); this is what the signer sees meanwhile.

type EmbedSignDonePageProps = {
  params: Promise<{ token: string }>;
  searchParams?: Promise<{
    copy?: string | string[];
    reviewed?: string | string[];
    approved?: string | string[];
    title?: string | string[];
  }>;
};

export default async function EmbedSignDonePage({
  searchParams,
  params,
}: EmbedSignDonePageProps) {
  const resolved = searchParams ? await searchParams : undefined;
  const envelopeTitle = Array.isArray(resolved?.title)
    ? resolved.title[0]
    : resolved?.title;

  return (
    <SigningDoneShell
      {...await signerCompletionState(
        (await params).token,
        typeof resolved?.copy === "string" ? resolved.copy : undefined,
      )}
      reviewed={resolved?.reviewed === "1"}
      approved={resolved?.approved === "1"}
      embedded
      envelopeTitle={envelopeTitle}
    />
  );
}
