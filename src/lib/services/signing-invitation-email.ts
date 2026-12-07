import { emailSubject } from "./email-subject.ts";
import { type Branding } from "../branding.ts";
import { formatDeadline } from "../envelope-deadline.ts";
import { escapeHtml } from "../utils/html.ts";
import { withUserEmailLegalFooter } from "./email-legal-footer.ts";
import { type TransactionalEmailMessage } from "./email.ts";

type SigningInvitationEmailInput = {
  branding: Branding;
  envelopeTitle: string;
  /** The envelope's deadline, when it has one. */
  expiresAt?: number | null;
  durable?: boolean;
  /**
   * Sent in Part 11 mode: the signer opens it with their own account, so
   * the email must not say no account is needed.
   */
  part11?: boolean;
  /** An approver is asked to approve, not to sign. A signer by default. */
  role?: "approver" | "signer";
  senderName: string;
  /**
   * Another signer of the envelope has the same email address, such as a
   * couple with one inbox. The email then names who it is for, in its
   * subject and its text, so each person opens their own link.
   */
  sharedAddress?: boolean;
  signerEmail: string;
  signerName: string;
  signingUrl: string;
};

/** "This request expires on …", or nothing for an envelope with no deadline. */
export function buildDeadlineLine(
  expiresAt: number | null | undefined,
  durable = false,
): string | null {
  if (durable) return "Open your signing link to see the current deadline.";
  return typeof expiresAt === "number"
    ? `This request expires on ${formatDeadline(expiresAt)}.`
    : null;
}

/** What the person is asked to do, in the invitation and the reminders. */
export function describeRequestedAction(
  role: "approver" | "signer" = "signer",
) {
  return role === "approver"
    ? {
        accountLine: "approve",
        linkText: "Review and approve or reject the document",
        noun: "approval",
        verb: "approve",
      }
    : {
        accountLine: "sign",
        linkText: "Review and sign the document",
        noun: "signature",
        verb: "sign",
      };
}

/**
 * The line about accounts. An ordinary envelope needs none. A Part 11
 * envelope is opened with the signer's own account (docs/part11, SIG-01).
 */
export function buildAccountLine(
  productName: string,
  accountLine: string,
  part11 = false,
): string {
  return part11
    ? `You will be asked for the email address and password of your own ${productName} account to ${accountLine}.`
    : `You do not need a ${productName} account to ${accountLine}.`;
}

/**
 * Prefixes messages addressed to a shared inbox so each signer can find
 * their own link.
 */
export function subjectForSigner(
  subject: string,
  signerName: string,
  sharedAddress = false,
): string {
  return sharedAddress ? `For ${signerName}: ${subject}` : subject;
}

/** Tells people who share an address which link is theirs, or nothing. */
export function buildSharedAddressLine(
  signerName: string,
  sharedAddress = false,
): string | null {
  return sharedAddress
    ? `This link is for ${signerName} only. Anyone else who shares this email address gets their own link.`
    : null;
}

export function buildSigningInvitationEmail(
  input: SigningInvitationEmailInput,
): TransactionalEmailMessage {
  const { productName } = input.branding;
  const action = describeRequestedAction(input.role);
  const subject = subjectForSigner(
    emailSubject`${input.senderName} requested your ${action.noun} on "${input.envelopeTitle}"`,
    input.signerName,
    input.sharedAddress,
  );
  const sharedAddressLine = buildSharedAddressLine(
    input.signerName,
    input.sharedAddress,
  );
  const deadlineLine = buildDeadlineLine(input.expiresAt, input.durable);
  const accountLine = buildAccountLine(
    productName,
    action.accountLine,
    input.part11,
  );
  const textBody = [
    `Hi ${input.signerName},`,
    "",
    `${input.senderName} sent you "${input.envelopeTitle}" through ${productName}.`,
    "",
    `${action.linkText} here:`,
    input.signingUrl,
    ...(sharedAddressLine ? ["", sharedAddressLine] : []),
    ...(deadlineLine ? ["", deadlineLine] : []),
    "",
    accountLine,
    "If you receive a newer invitation or reminder link, use the newest one.",
  ].join("\n");
  const htmlBody = [
    `<p>Hi ${escapeHtml(input.signerName)},</p>`,
    `<p>${escapeHtml(input.senderName)} sent you &ldquo;${escapeHtml(input.envelopeTitle)}&rdquo; through ${escapeHtml(productName)}.</p>`,
    `<p><a href="${escapeHtml(input.signingUrl)}">${escapeHtml(action.linkText)}</a></p>`,
    sharedAddressLine ? `<p>${escapeHtml(sharedAddressLine)}</p>` : "",
    deadlineLine ? `<p>${escapeHtml(deadlineLine)}</p>` : "",
    `<p>${escapeHtml(accountLine)}</p>`,
    "<p>If you receive a newer invitation or reminder link, use the newest one.</p>",
  ].join("");
  const legalFooter = withUserEmailLegalFooter(
    {
      htmlBody,
      textBody,
    },
    input.branding,
  );

  return {
    htmlBody: legalFooter.htmlBody,
    subject,
    template: "signing_invitation",
    textBody: legalFooter.textBody,
    to: input.signerEmail,
  };
}
