import { createHash } from "node:crypto";

import nodemailer, { type Transporter } from "nodemailer";

import { readEnv, type EnvSource } from "../utils/env.ts";
import { type EmailAddresses, getAddressDomain } from "./email-addresses.ts";
import type {
  EmailDeliveryResult,
  EmailSendOptions,
  EmailService,
  TransactionalEmailMessage,
} from "./email.ts";
import { assertServiceConfig } from "./service-config.ts";

// Sending through any SMTP server (EMAIL_DRIVER=smtp), for example Azure
// Communication Services (smtp.azurecomm.net:587). The server, not this app,
// decides which sender addresses are allowed: the domain has to be verified
// there, and the sender is best fixed with EMAIL_FROM.
//
//   SMTP_HOST               the server (required)
//   SMTP_PORT               587 by default, 465 with SMTP_SECURE=true
//   SMTP_SECURE             "true" for implicit TLS; otherwise STARTTLS is
//                           required
//   SMTP_USERNAME           and SMTP_PASSWORD, when the server wants a login
//   SMTP_MAX_MESSAGE_BYTES  the largest message the server takes, 10 MB by
//                           default (Azure Communication Services' limit).
//                           Completed copies that would not fit go out with
//                           download links instead of attachments.

export const SMTP_ENV_KEYS = ["SMTP_HOST"] as const;

/** How often a message the server turned away for now (4xx) is tried again. */
const TRANSIENT_RETRIES = 3;
const TRANSIENT_WAIT_MS = 2_000;

/** Fail fast on a wrong host or port instead of holding the request. */
const CONNECTION_TIMEOUT_MS = 10_000;
const GREETING_TIMEOUT_MS = 10_000;
const SOCKET_TIMEOUT_MS = 60_000;

const DEFAULT_MAX_MESSAGE_BYTES = 10 * 1024 * 1024;
/** Room for headers, the text and HTML bodies and MIME boundaries. */
const MESSAGE_OVERHEAD_BYTES = 256 * 1024;
/**
 * Base64 makes attachments a third larger, and its 76-character lines add
 * a line break each.
 */
const BASE64_GROWTH = (4 / 3) * (78 / 76);

/** The part of nodemailer's transport used here. Replaced by a fake in tests. */
export type SmtpTransport = Pick<Transporter, "sendMail">;

export type SmtpSettings = {
  host: string;
  maxMessageBytes: number;
  password?: string;
  port: number;
  secure: boolean;
  username?: string;
};

/** The largest message the SMTP server takes (SMTP_MAX_MESSAGE_BYTES). */
export function readSmtpMaxMessageBytes(env: EnvSource = process.env): number {
  const value = Number.parseInt(
    readEnv(env, "SMTP_MAX_MESSAGE_BYTES") ?? "",
    10,
  );

  return Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_MAX_MESSAGE_BYTES;
}

export function readSmtpSettings(env: EnvSource = process.env): SmtpSettings {
  assertServiceConfig("email", SMTP_ENV_KEYS, env);

  const port = Number.parseInt(readEnv(env, "SMTP_PORT") ?? "", 10);
  const secureValue = readEnv(env, "SMTP_SECURE")?.toLowerCase();
  const secure = secureValue === "1" || secureValue === "true";

  return {
    host: readEnv(env, "SMTP_HOST")!,
    maxMessageBytes: readSmtpMaxMessageBytes(env),
    password: readEnv(env, "SMTP_PASSWORD"),
    // Implicit TLS on the STARTTLS port fails with a confusing error.
    port: Number.isFinite(port) && port > 0 ? port : secure ? 465 : 587,
    secure,
    username: readEnv(env, "SMTP_USERNAME"),
  };
}

/**
 * Names the route a message takes: server, port, login and sender. A test
 * email that got through vouches for this route only, so a change to any of
 * it asks for a new one. The password is left out; a wrong one fails the
 * next send loudly instead of slipping through.
 */
export function describeSmtpRoute(
  settings: SmtpSettings,
  senderAddress: string,
): string {
  return [
    "smtp",
    settings.host.toLowerCase(),
    String(settings.port),
    settings.secure ? "tls" : "starttls",
    settings.username ?? "",
    senderAddress.toLowerCase(),
  ].join("|");
}

/** The route of the current SMTP setup, or null when it is not SMTP or incomplete. */
export function currentSmtpRoute(
  env: EnvSource,
  senderAddress: string,
): string | null {
  try {
    return describeSmtpRoute(readSmtpSettings(env), senderAddress);
  } catch {
    return null;
  }
}

/**
 * How many bytes of attachments fit into a message of the server's size
 * limit once they are base64 encoded next to the rest of the message.
 */
export function smtpAttachmentBudget(maxMessageBytes: number): number {
  return Math.max(
    0,
    Math.floor((maxMessageBytes - MESSAGE_OVERHEAD_BYTES) / BASE64_GROWTH),
  );
}

/** The nodemailer transport options for these settings. */
export function smtpTransportOptions(settings: SmtpSettings) {
  return {
    auth: settings.username
      ? { pass: settings.password ?? "", user: settings.username }
      : undefined,
    connectionTimeout: CONNECTION_TIMEOUT_MS,
    greetingTimeout: GREETING_TIMEOUT_MS,
    host: settings.host,
    port: settings.port,
    // Without implicit TLS, the connection must still be upgraded: mail
    // carries signing links and must never cross the network in the clear.
    requireTLS: !settings.secure,
    secure: settings.secure,
    socketTimeout: SOCKET_TIMEOUT_MS,
    tls: { minVersion: "TLSv1.2" as const },
  };
}

/**
 * A Message-ID derived from the idempotency key, so a message sent twice for
 * the same reason carries the same ID and mail clients can drop the copy.
 * SMTP has no idempotency of its own.
 */
function messageIdFor(
  key: string | undefined,
  to: string,
  senderAddress: string,
): string | undefined {
  if (!key) {
    return undefined;
  }

  const domain = getAddressDomain(senderAddress) ?? "signudoc.invalid";
  const digest = createHash("sha256").update(`${key}\n${to}`).digest("hex");

  return `<${digest.slice(0, 40)}@${domain}>`;
}

function isTransient(error: unknown): boolean {
  const code = (error as { responseCode?: number } | null)?.responseCode;

  return typeof code === "number" && code >= 400 && code < 500;
}

function waitFor(milliseconds: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, milliseconds);
  });
}

type CreateSmtpEmailServiceOptions = {
  env?: EnvSource;
  resolveAddresses: () => Promise<EmailAddresses>;
  transport?: SmtpTransport;
  wait?: (milliseconds: number) => Promise<void>;
};

export function createSmtpEmailService({
  env = process.env,
  resolveAddresses,
  transport,
  wait = waitFor,
}: CreateSmtpEmailServiceOptions): EmailService {
  const client =
    transport ??
    nodemailer.createTransport(smtpTransportOptions(readSmtpSettings(env)));

  async function send(
    message: TransactionalEmailMessage,
    options?: EmailSendOptions,
  ): Promise<EmailDeliveryResult> {
    const config = await resolveAddresses();
    const mail = {
      attachments: message.attachments?.map((attachment) => ({
        // A view on the same bytes: the PDF is not copied per recipient.
        content: Buffer.from(
          attachment.content.buffer,
          attachment.content.byteOffset,
          attachment.content.byteLength,
        ),
        contentType: attachment.contentType,
        filename: attachment.filename,
      })),
      from: config.senderAddress,
      headers: { "X-SignuDoc-Category": message.template },
      html: message.htmlBody,
      messageId: messageIdFor(
        options?.idempotencyKey,
        message.to,
        config.senderAddress,
      ),
      replyTo: message.replyTo ?? config.supportAddress ?? undefined,
      subject: message.subject,
      text: message.textBody,
      // One address, never parsed as a list.
      to: { address: message.to, name: "" },
    };

    for (let attempt = 0; ; attempt += 1) {
      try {
        const info = await client.sendMail(mail);

        return {
          accepted: (info.accepted ?? []).map(String),
          messageId: info.messageId,
          rejected: (info.rejected ?? []).map(String),
        };
      } catch (error) {
        if (!isTransient(error) || attempt >= TRANSIENT_RETRIES) {
          throw error instanceof Error
            ? error
            : new Error("Email delivery failed.");
        }

        await wait(TRANSIENT_WAIT_MS * (attempt + 1));
      }
    }
  }

  return {
    maxAttachmentBytes: smtpAttachmentBudget(readSmtpMaxMessageBytes(env)),
    send,
    async sendBatch(messages, options) {
      const results: EmailDeliveryResult[] = [];

      // One at a time: SMTP servers such as Azure Communication Services
      // limit how many messages a minute they take.
      for (const [index, message] of messages.entries()) {
        results.push(
          await send(
            message,
            options?.idempotencyKey
              ? { idempotencyKey: `${options.idempotencyKey}:${String(index)}` }
              : undefined,
          ),
        );
      }

      return results;
    },
  };
}
