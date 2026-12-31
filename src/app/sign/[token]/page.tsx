import { cookies, headers } from "next/headers";

import { SigningShell } from "@/components/signing/signing-shell";
import { getDb } from "@/lib/db/connection";
import { getAuthSession } from "@/lib/auth/server";
import { isEmbeddedEnvelope } from "@/lib/embedding";
import {
  readSignature,
  savedSignatureAccountForSigner,
} from "@/lib/saved-signature";
import {
  getClientIpAddress,
  getRequestUserAgent,
} from "@/lib/security/request";
import type { SigningVerificationState } from "@/lib/schemas/signing";
import { verifiedMethodsFromCookies } from "@/lib/signer-checks";
import {
  SigningAccessError,
  SigningVerificationRequiredError,
  getSigningPayloadForToken,
} from "@/lib/signing";

type SignPageProps = {
  params: Promise<{
    token: string;
  }>;
  searchParams: Promise<{ signatureProblem?: string | string[] }>;
};

const SIGNATURE_PROBLEMS = ["cancelled", "expired", "failed", "name"] as const;

export default async function SignPage({
  params,
  searchParams,
}: SignPageProps) {
  const { token } = await params;
  const { signatureProblem: problemParam } = await searchParams;
  const signatureProblem =
    SIGNATURE_PROBLEMS.find((problem) => problem === problemParam) ?? null;
  let initialState:
    | "already-signed"
    | "completed"
    | "declined"
    | "error"
    | "expired"
    | "voided"
    | undefined;
  let record: Awaited<ReturnType<typeof getSigningPayloadForToken>> | null =
    null;
  let verification: SigningVerificationState | null = null;

  try {
    const requestHeaders = await headers();
    const cookieStore = await cookies();

    record = await getSigningPayloadForToken(token, {
      database: getDb(),
      requestMeta: {
        ipAddress: getClientIpAddress(requestHeaders),
        userAgent: getRequestUserAgent(requestHeaders),
      },
      verifiedMethods: verifiedMethodsFromCookies(
        token,
        (name) => cookieStore.get(name)?.value,
      ),
    });
  } catch (error) {
    if (error instanceof SigningVerificationRequiredError) {
      verification = error.details;
    } else if (error instanceof SigningAccessError) {
      initialState = error.state;
    } else {
      initialState = "error";
    }
  }

  // Only for someone signed in to the account that confirmed the signer's
  // address: the link alone may have been forwarded or sent to a shared
  // inbox. Never on an embedded envelope, whose framing app holds the link.
  const signatureAccount = record
    ? savedSignatureAccountForSigner(
        (await getAuthSession().catch(() => null))?.user,
        record.signer.email,
      )
    : null;
  const canRememberSignature =
    record && signatureAccount
      ? !(await isEmbeddedEnvelope(record.envelopeId).catch(() => true))
      : false;
  const savedSignature =
    canRememberSignature && signatureAccount
      ? await readSignature(signatureAccount).catch(() => null)
      : null;

  return (
    <SigningShell
      initialState={initialState}
      key={token}
      record={record ?? undefined}
      savedSignature={savedSignature}
      signatureProblem={signatureProblem}
      canRememberSignature={canRememberSignature}
      token={token}
      verification={verification ?? undefined}
    />
  );
}
