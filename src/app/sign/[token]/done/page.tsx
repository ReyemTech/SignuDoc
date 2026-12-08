import { signerCompletionState } from "@/lib/downloads";
import { SigningDoneShell } from "@/components/signing/signing-done-shell";
import { SigningStateScreen } from "@/components/signing/signing-state-screen";

type SignDonePageProps = {
  params: Promise<{ token: string }>;
  searchParams?: Promise<{
    copy?: string | string[];
    reviewed?: string | string[];
    approved?: string | string[];
    status?: string | string[];
    title?: string | string[];
  }>;
};

export default async function SignDonePage({
  searchParams,
  params,
}: SignDonePageProps) {
  const resolvedSearchParams = searchParams ? await searchParams : undefined;
  const status = Array.isArray(resolvedSearchParams?.status)
    ? resolvedSearchParams.status[0]
    : resolvedSearchParams?.status;

  if (status === "document-signed")
    return (
      <SigningStateScreen
        title="Document signed"
        description="Open your signing invitation to continue with the remaining documents."
      />
    );

  if (status === "voided") {
    return (
      <SigningStateScreen
        description="The sender cancelled this document. No further action is needed."
        title="This envelope has been voided"
      />
    );
  }

  if (status === "declined") {
    return (
      <SigningStateScreen
        description="A signer declined, or an approver rejected, this document. No further action is needed."
        title="This envelope has been declined"
      />
    );
  }

  const envelopeTitle = Array.isArray(resolvedSearchParams?.title)
    ? resolvedSearchParams.title[0]
    : resolvedSearchParams?.title;

  return (
    <SigningDoneShell
      {...await signerCompletionState(
        (await params).token,
        typeof resolvedSearchParams?.copy === "string"
          ? resolvedSearchParams.copy
          : undefined,
      )}
      reviewed={resolvedSearchParams?.reviewed === "1"}
      approved={resolvedSearchParams?.approved === "1"}
      envelopeTitle={envelopeTitle}
    />
  );
}
