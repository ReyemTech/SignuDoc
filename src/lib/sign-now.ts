import { firstStepSigners, type SteppedSigner } from "./signing-steps.ts";

export type SignNowCandidate = SteppedSigner & {
  email: string;
  id: string;
  role?: string | null;
};

/**
 * The signer the sender can sign as straight after sending, without waiting
 * for their invitation: someone in the signing order with the sender's own
 * email address and the Signer role, on an envelope where everyone signs at
 * the same time, so it is already their turn. Copy recipients are never in
 * the signing order, and approvers have no fields to sign, so neither is
 * offered. Null when there is no such signer, or when more than one has the
 * sender's address and it is not clear which one the sender is.
 */
export function findSignNowSigner<T extends SignNowCandidate>(
  signers: readonly T[],
  senderEmail: string,
): T | null {
  const email = senderEmail.trim().toLowerCase();

  if (!email || signers.length === 0) {
    return null;
  }

  // Ordered signing: someone signs before or after someone else.
  if (firstStepSigners(signers).length !== signers.length) {
    return null;
  }

  const matches = signers.filter(
    (signer) => signer.email.trim().toLowerCase() === email,
  );

  if (matches.length !== 1) {
    return null;
  }

  const [match] = matches;

  return (match!.role ?? "signer") === "signer" ? match! : null;
}
