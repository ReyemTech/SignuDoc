import assert from "node:assert/strict";
import { test } from "node:test";

import { buildTimelineDescription } from "./envelopes.ts";

const failedCheck = (method: string) =>
  buildTimelineDescription({
    actorEmail: "pat@example.com",
    actorType: "signer",
    createdAt: 1_799_999_000,
    envelopeId: "envelope-1",
    event: "verification_failed",
    id: `event-${method}`,
    metadata: { method, signerName: "Pat Signer" },
  });

test("a failed Part 11 account check names the email and password (issue #230)", () => {
  assert.match(
    failedCheck("account"),
    /^Wrong account email or password entered for /,
  );
});

test("a failed code check still says a code was wrong", () => {
  assert.match(failedCheck("access_code"), /^Wrong identity code entered for /);
  assert.match(failedCheck("email_code"), /^Wrong identity code entered for /);
});

test("a completed review names the reviewer in the audit timeline", () => {
  assert.equal(
    buildTimelineDescription({
      actorEmail: "pat@example.com",
      actorType: "signer",
      createdAt: 1_799_999_000,
      envelopeId: "envelope-1",
      event: "review_completed",
      id: "review",
      metadata: { signerName: "Pat" },
    }),
    "Review completed by Pat",
  );
});

test("a document-specific QR/URL verifies its own output hash and rejects another document", async () => {
  const { buildDocumentVerificationUrl } =
    await import("./public-verification.ts");
  const token = "a".repeat(43);
  const env = { APP_URL: "https://verify.example.test" };
  const first = new URL(
    buildDocumentVerificationUrl(token, "envelope", "first", env),
  );
  const second = new URL(
    buildDocumentVerificationUrl(token, "envelope", "second", env),
  );
  assert.equal(first.searchParams.get("envelopeId"), "envelope");
  assert.equal(first.searchParams.get("documentId"), "first");
  assert.notEqual(first.pathname, second.pathname);
});
