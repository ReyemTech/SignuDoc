import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildEnvelopeOriginalPdfKey,
  buildEnvelopeThumbnailKey,
  buildTemplatePdfKey,
} from "./storage-keys.ts";

const envelopeId = "0b7f6f0e-2f6a-4d0c-9a53-3f0e7c1f9a11";

test("the picture sits beside the original", () => {
  const sourcePdfKey = buildEnvelopeOriginalPdfKey({
    envelopeId,
    userId: "sender",
  });

  assert.equal(
    buildEnvelopeThumbnailKey({ envelopeId, sourcePdfKey, userId: "sender" }),
    `users/sender/envelopes/${envelopeId}/thumbnail.jpg`,
  );
});

test("the picture stays where the files are when the envelope changes hands", () => {
  const sourcePdfKey = buildEnvelopeOriginalPdfKey({
    envelopeId,
    userId: "sender",
  });

  assert.equal(
    buildEnvelopeThumbnailKey({ envelopeId, sourcePdfKey, userId: "keeper" }),
    `users/sender/envelopes/${envelopeId}/thumbnail.jpg`,
  );
});

test("an original in a shared folder does not share its picture", () => {
  assert.equal(
    buildEnvelopeThumbnailKey({
      envelopeId,
      sourcePdfKey: "imports/batch-7/contract.pdf",
      userId: "sender",
    }),
    `users/sender/envelopes/${envelopeId}/thumbnail.jpg`,
  );
  assert.equal(
    buildEnvelopeThumbnailKey({
      envelopeId,
      sourcePdfKey: "contract.pdf",
      userId: "sender",
    }),
    `users/sender/envelopes/${envelopeId}/thumbnail.jpg`,
  );
});

test("a template's document is kept apart from every envelope's", () => {
  const templateKey = buildTemplatePdfKey({
    templateId: envelopeId,
    userId: "sender",
  });

  assert.equal(
    templateKey,
    `users/sender/templates/${envelopeId}/original.pdf`,
  );
  assert.notEqual(
    templateKey,
    buildEnvelopeOriginalPdfKey({ envelopeId, userId: "sender" }),
  );
});

test("document keys distinguish source, output and both certificate audiences across attempts", async () => {
  const {
    buildEnvelopeSignedPdfKey,
    buildEnvelopeCertificateKey,
    buildFinalizationAttemptKeys,
    parseFinalizationAttemptKey,
  } = await import("./storage-keys.ts");
  const identity = { userId: "sender", envelopeId, documentId: "document-a" };
  const prefix = `users/sender/envelopes/${envelopeId}/documents/document-a`;
  assert.equal(buildEnvelopeOriginalPdfKey(identity), prefix + "/original.pdf");
  assert.equal(buildEnvelopeSignedPdfKey(identity), prefix + "/final.pdf");
  assert.equal(
    buildEnvelopeCertificateKey({ ...identity, audience: "internal" }),
    prefix + "/certificates/internal.pdf",
  );
  const attemptId = "c3372303-136f-4987-a31e-49c683ec1f5e";
  const attempt = buildFinalizationAttemptKeys({ ...identity, attemptId });
  for (const [name, suffix] of Object.entries({
    signedPdf: "/final.pdf",
    certificate: "/certificates/internal.pdf",
    recipientCertificate: "/certificates/recipient.pdf",
  }) as [keyof typeof attempt, string][]) {
    const key = prefix + "/finalization/" + attemptId + suffix;
    assert.equal(attempt[name], key);
    assert.deepEqual(parseFinalizationAttemptKey(key), {
      envelopeId,
      documentId: identity.documentId,
      leaseToken: attemptId,
      internalKey: key.replace("/recipient.pdf", "/internal.pdf"),
    });
  }
  for (const documentId of ["", ".", "..", "one/two", "one\\two"]) {
    assert.throws(() =>
      buildEnvelopeOriginalPdfKey({ ...identity, documentId }),
    );
  }
});
