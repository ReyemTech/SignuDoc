import { type DbExecutor, queryMany } from "./db/connection.ts";
import { signersSharingEmail } from "./schemas/signer.ts";

/**
 * The ids of an envelope's signers and approvers whose email address
 * another of them also has, such as a couple with one inbox. The emails
 * they are sent say who each one is for, so each opens their own link.
 * Copy recipients never share a signer's address, so they are left out.
 */
export async function findSignersSharingEmail(
  envelopeId: string,
  database: DbExecutor,
): Promise<Set<string>> {
  const signers = await queryMany<{ email: string; id: string }>(
    database,
    `
      SELECT id, email
      FROM signers
      WHERE envelope_id = $1
        AND role IN ('signer', 'approver')
    `,
    [envelopeId],
  );

  return signersSharingEmail(signers);
}

/**
 * The same, for an email that must go out even if this lookup fails: the
 * email then goes out without naming who it is for, as it always did.
 */
export async function findSignersSharingEmailOrNone(
  envelopeId: string,
  database: DbExecutor,
): Promise<Set<string>> {
  try {
    return await findSignersSharingEmail(envelopeId, database);
  } catch (error) {
    console.error(
      `Looking up shared email addresses on envelope ${envelopeId} failed:`,
      error,
    );

    return new Set();
  }
}
