import assert from "node:assert/strict";
import { test } from "node:test";

import type { EmailStatus } from "./email-status.ts";
import { testEmailReply } from "./email-test.ts";

const status: EmailStatus = {
  domain: "acme.com",
  senderAddress: "sign@acme.com",
  state: "domain_missing",
};

test("a failed test email is answered with 200 and the provider's reason", () => {
  const message = "The acme.com domain is not verified.";
  const reply = testEmailReply(status, { message, sent: false });

  // Not 502: a reverse proxy such as Cloudflare would replace that with its
  // own HTML page, and the reason would never reach the settings page.
  assert.equal(reply.httpStatus, 200);
  assert.equal(reply.body.test.sent, false);
  assert.equal(
    reply.body.test.sent ? undefined : reply.body.test.message,
    message,
  );
  assert.equal(reply.body.status, status);
});

test("a test email that was sent is answered with 200 too", () => {
  const reply = testEmailReply(status, { sent: true, to: "admin@acme.com" });

  assert.equal(reply.httpStatus, 200);
  assert.deepEqual(reply.body.test, { sent: true, to: "admin@acme.com" });
});
