import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createEmailService,
  fitsAsAttachments,
  MAX_ATTACHMENT_BYTES,
  resolveEmailDriver,
} from "./email.ts";
import {
  readSmtpSettings,
  smtpAttachmentBudget,
  smtpTransportOptions,
  type SmtpTransport,
} from "./email-smtp.ts";
import { ServiceConfigurationError } from "./service-config.ts";

const addresses = async () => ({
  senderAddress: "Pexon <noreply@sign-mail.example.com>",
  supportAddress: "support@example.com",
});

function createFakeTransport(failures: number[] = []) {
  const sent: Array<Record<string, unknown>> = [];
  const transport: SmtpTransport = {
    // @ts-expect-error The fake answers with only the fields the driver reads.
    async sendMail(mail: Record<string, unknown>) {
      const code = failures.shift();

      if (code) {
        throw Object.assign(new Error(`SMTP ${String(code)}`), {
          responseCode: code,
        });
      }

      sent.push(mail);

      return {
        accepted: [(mail.to as { address: string }).address],
        messageId: "<id@example.com>",
        rejected: [],
      };
    },
  };

  return { sent, transport };
}

test("EMAIL_DRIVER resolves to smtp when an SMTP server is named", () => {
  assert.equal(resolveEmailDriver({ SMTP_HOST: "smtp.azurecomm.net" }), "smtp");
  assert.equal(resolveEmailDriver({ EMAIL_DRIVER: "smtp" }), "smtp");
  assert.equal(
    resolveEmailDriver({ EMAIL_DRIVER: "resend", SMTP_HOST: "smtp.x" }),
    "resend",
  );
  assert.equal(resolveEmailDriver({}), "resend");
});

test("Resend stays the driver when it is set up, unless smtp is chosen", () => {
  assert.equal(
    resolveEmailDriver({ RESEND_API_KEY: "re_test", SMTP_HOST: "smtp.x" }),
    "resend",
  );
  assert.equal(
    resolveEmailDriver({
      EMAIL_DRIVER: "smtp",
      RESEND_API_KEY: "re_test",
      SMTP_HOST: "smtp.x",
    }),
    "smtp",
  );
});

test("SMTP settings default to port 587 with STARTTLS", () => {
  assert.deepEqual(
    readSmtpSettings({
      SMTP_HOST: "smtp.azurecomm.net",
      SMTP_PASSWORD: "secret",
      SMTP_USERNAME: "user",
    }),
    {
      host: "smtp.azurecomm.net",
      maxMessageBytes: 10 * 1024 * 1024,
      password: "secret",
      port: 587,
      secure: false,
      username: "user",
    },
  );
  assert.equal(
    readSmtpSettings({ SMTP_HOST: "h", SMTP_PORT: "2465", SMTP_SECURE: "true" })
      .port,
    2465,
  );
});

test("implicit TLS without a port uses 465", () => {
  const settings = readSmtpSettings({ SMTP_HOST: "h", SMTP_SECURE: "true" });

  assert.equal(settings.secure, true);
  assert.equal(settings.port, 465);
});

test("the transport requires TLS 1.2 and gives up quickly", () => {
  const startTls = smtpTransportOptions(readSmtpSettings({ SMTP_HOST: "h" }));

  assert.equal(startTls.requireTLS, true);
  assert.equal(startTls.secure, false);
  assert.equal(startTls.tls.minVersion, "TLSv1.2");
  assert.equal(startTls.connectionTimeout, 10_000);
  assert.equal(startTls.greetingTimeout, 10_000);
  assert.equal(startTls.socketTimeout, 60_000);

  const implicit = smtpTransportOptions(
    readSmtpSettings({ SMTP_HOST: "h", SMTP_SECURE: "true" }),
  );

  assert.equal(implicit.secure, true);
  assert.equal(implicit.tls.minVersion, "TLSv1.2");
});

test("completed copies only go as attachments when the server takes them", () => {
  const budget = smtpAttachmentBudget(10 * 1024 * 1024);
  const pdf = (bytes: number) => [
    {
      content: new Uint8Array(bytes),
      contentType: "application/pdf",
      filename: "signed.pdf",
    },
  ];

  // About 7.3 MB of PDF fits into Azure Communication Services' 10 MB.
  assert.ok(budget > 7 * 1024 * 1024 && budget < 7.5 * 1024 * 1024);
  assert.equal(fitsAsAttachments(pdf(5 * 1024 * 1024), budget), true);
  assert.equal(fitsAsAttachments(pdf(8 * 1024 * 1024), budget), false);

  const service = createEmailService({
    env: { EMAIL_DRIVER: "smtp", SMTP_HOST: "h" },
    resolveAddresses: addresses,
    smtpTransport: createFakeTransport().transport,
  });

  assert.equal(service.maxAttachmentBytes, budget);
  assert.ok(budget < MAX_ATTACHMENT_BYTES);
  assert.equal(
    createEmailService({
      env: { SMTP_HOST: "h", SMTP_MAX_MESSAGE_BYTES: "41943040" },
      resolveAddresses: addresses,
      smtpTransport: createFakeTransport().transport,
    }).maxAttachmentBytes,
    smtpAttachmentBudget(40 * 1024 * 1024),
  );
});

test("a missing SMTP_HOST is a known setup state", () => {
  assert.throws(
    () => createEmailService({ env: { EMAIL_DRIVER: "smtp" } }),
    (error: unknown) =>
      error instanceof ServiceConfigurationError &&
      error.message.startsWith("email service "),
  );
});

test("messages carry sender, reply-to, body and attachments", async () => {
  const { sent, transport } = createFakeTransport();
  const service = createEmailService({
    env: {},
    resolveAddresses: addresses,
    smtpTransport: transport,
  });

  const result = await service.send(
    {
      attachments: [
        {
          content: new Uint8Array([37, 80, 68, 70]),
          contentType: "application/pdf",
          filename: "signed.pdf",
        },
      ],
      htmlBody: "<p>Hi</p>",
      subject: "Please sign",
      template: "test_email",
      textBody: "Hi",
      to: "signer@example.com",
    },
    { idempotencyKey: "invite:1" },
  );

  assert.deepEqual(result.accepted, ["signer@example.com"]);

  const mail = sent[0]!;
  assert.equal(mail.from, "Pexon <noreply@sign-mail.example.com>");
  assert.equal(mail.replyTo, "support@example.com");
  // An object, so the address is never parsed as a list of several.
  assert.deepEqual(mail.to, { address: "signer@example.com", name: "" });
  assert.equal(mail.text, "Hi");
  assert.equal(mail.html, "<p>Hi</p>");
  assert.match(
    mail.messageId as string,
    /^<[0-9a-f]{40}@sign-mail\.example\.com>$/,
  );
  assert.equal((mail.attachments as unknown[]).length, 1);
});

test("the same idempotency key gives the same Message-ID", async () => {
  const { sent, transport } = createFakeTransport();
  const service = createEmailService({
    env: {},
    resolveAddresses: addresses,
    smtpTransport: transport,
  });
  const message = {
    subject: "s",
    template: "test_email" as const,
    textBody: "t",
    to: "a@example.com",
  };

  await service.send(message, { idempotencyKey: "k" });
  await service.send(message, { idempotencyKey: "k" });

  assert.equal(sent[0]!.messageId, sent[1]!.messageId);
});

test("a temporary refusal is tried again, a permanent one is not", async () => {
  const waits: number[] = [];
  const wait = async (ms: number) => {
    waits.push(ms);
  };
  const message = {
    subject: "s",
    template: "test_email" as const,
    textBody: "t",
    to: "a@example.com",
  };

  const transient = createFakeTransport([451, 421]);
  await createEmailService({
    env: {},
    resolveAddresses: addresses,
    smtpTransport: transient.transport,
    wait,
  }).send(message);
  assert.equal(transient.sent.length, 1);
  assert.equal(waits.length, 2);

  const permanent = createFakeTransport([550]);
  await assert.rejects(() =>
    createEmailService({
      env: {},
      resolveAddresses: addresses,
      smtpTransport: permanent.transport,
      wait,
    }).send(message),
  );
  assert.equal(permanent.sent.length, 0);
});

test("a batch is sent one message at a time", async () => {
  const { sent, transport } = createFakeTransport();
  const results = await createEmailService({
    env: {},
    resolveAddresses: addresses,
    smtpTransport: transport,
  }).sendBatch(
    ["a@example.com", "b@example.com"].map((to) => ({
      subject: "s",
      template: "test_email" as const,
      textBody: "t",
      to,
    })),
    { idempotencyKey: "batch" },
  );

  assert.equal(results.length, 2);
  assert.deepEqual(
    sent.map((mail) => (mail.to as { address: string }).address),
    ["a@example.com", "b@example.com"],
  );
  assert.notEqual(sent[0]!.messageId, sent[1]!.messageId);
});
