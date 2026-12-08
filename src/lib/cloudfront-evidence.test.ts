import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  captureCloudFrontEvidence,
  isRequestEvidenceCollectionEnabled,
  buildRequestEvidenceMetadata,
  auditEventDisplayLabel,
  enabledCloudFrontEvidence,
  redactEvidenceMetadataForRecipients,
  withDocumentHashes,
} from "./cloudfront-evidence.ts";
import { auditLogMetadata } from "./security/logging.ts";
import { logAuditRecord } from "./security/logging.ts";
import { webhookEventForAuditEvent } from "./webhooks/events.ts";
import { computeAuditRowHash } from "./services/audit.ts";
import { auditCsvRequestEvidence } from "./audit-export.ts";

const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

test("captures the CloudFront request evidence allowlist and ignores unrelated headers", () => {
  const headers = new Headers({
    "cloudfront-viewer-address": "203.0.113.10:51324",
    "cloudfront-viewer-asn": "64500",
    "cloudfront-viewer-isp": "Example Network",
    "cloudfront-viewer-country": "CA",
    "cloudfront-viewer-country-name": "Canada",
    "cloudfront-viewer-city": "Toronto",
    "cloudfront-viewer-country-region": "ON",
    "cloudfront-viewer-country-region-name": "Ontario",
    "cloudfront-viewer-postal-code": "M5V 2T6",
    "cloudfront-viewer-metro-code": "0",
    "cloudfront-viewer-latitude": "43.64",
    "cloudfront-viewer-longitude": "-79.39",
    "cloudfront-viewer-time-zone": "America/Toronto",
    "cloudfront-viewer-tls": "TLSv1.3:TLS_AES_128_GCM_SHA256: h2",
    "cloudfront-viewer-http-version": "2.0",
    "cloudfront-viewer-ja3-fingerprint": "ja3-example",
    "cloudfront-viewer-ja4-fingerprint": "ja4-example",
    "cloudfront-viewer-header-order": "host,user-agent,accept",
    "cloudfront-viewer-header-count": "7",
    "cloudfront-is-mobile-viewer": "true",
    "cloudfront-is-tablet-viewer": "false",
    "cloudfront-is-desktop-viewer": "false",
    "cloudfront-is-smarttv-viewer": "false",
    "cloudfront-is-ios-viewer": "true",
    "cloudfront-is-android-viewer": "false",
    "cloudfront-forwarded-proto": "https",
    "user-agent":
      "Example/1 https://user:secret@example.test/private?token=abc",
    "accept-language": "en-CA,en;q=0.9",
    referer: "https://sender.example/sign/opaque-secret?token=opaque-secret",
    "x-amz-cf-id": "request-id-example",
    "x-client-ip": "198.51.100.99",
  });

  assert.deepEqual(captureCloudFrontEvidence(headers), {
    "cloudfront-viewer-address": "203.0.113.10:51324",
    "cloudfront-viewer-asn": "64500",
    "cloudfront-viewer-isp": "Example Network",
    "cloudfront-viewer-country": "CA",
    "cloudfront-viewer-country-name": "Canada",
    "cloudfront-viewer-city": "Toronto",
    "cloudfront-viewer-country-region": "ON",
    "cloudfront-viewer-country-region-name": "Ontario",
    "cloudfront-viewer-postal-code": "M5V 2T6",
    "cloudfront-viewer-metro-code": "0",
    "cloudfront-viewer-latitude": "43.64",
    "cloudfront-viewer-longitude": "-79.39",
    "cloudfront-viewer-time-zone": "America/Toronto",
    "cloudfront-viewer-tls": "TLSv1.3:TLS_AES_128_GCM_SHA256: h2",
    "cloudfront-viewer-http-version": "2.0",
    "cloudfront-viewer-ja3-fingerprint": "ja3-example",
    "cloudfront-viewer-ja4-fingerprint": "ja4-example",
    "cloudfront-viewer-header-order": "host,user-agent,accept",
    "cloudfront-viewer-header-count": "7",
    "cloudfront-is-mobile-viewer": "true",
    "cloudfront-is-tablet-viewer": "false",
    "cloudfront-is-desktop-viewer": "false",
    "cloudfront-is-smarttv-viewer": "false",
    "cloudfront-is-ios-viewer": "true",
    "cloudfront-is-android-viewer": "false",
    "cloudfront-forwarded-proto": "https",
    "user-agent": "Example/1 [redacted-url]",
    "accept-language": "en-CA,en;q=0.9",
    referer: "https://sender.example",
    "x-amz-cf-id": "request-id-example",
  });
});

test("does not accept CloudFront evidence from JSON or URL parameters", () => {
  const request = new Request(
    "https://signudoc.example/api/signing/token?cloudfront-viewer-address=198.51.100.4%3A1234",
    {
      body: JSON.stringify({
        "cloudfront-viewer-address": "198.51.100.4:1234",
      }),
      headers: { "content-type": "application/json" },
      method: "POST",
    },
  );

  assert.deepEqual(captureCloudFrontEvidence(request.headers), {});
});

test("does not emit absent or empty CloudFront values", () => {
  const headers = new Headers({
    "cloudfront-viewer-address": "  ",
    "cloudfront-viewer-country": "CA",
  });

  assert.deepEqual(captureCloudFrontEvidence(headers), {
    "cloudfront-viewer-country": "CA",
  });
});

test("preserves CloudFront header-order values up to the documented limit", () => {
  const order = "a".repeat(7680);
  const headers = new Headers({ "cloudfront-viewer-header-order": order });

  assert.equal(
    captureCloudFrontEvidence(headers)["cloudfront-viewer-header-order"],
    order,
  );
});

test("omits the collection flag by default", () => {
  assert.equal(isRequestEvidenceCollectionEnabled({}), false);
});

test("keeps request evidence collection disabled unless explicitly enabled", () => {
  assert.equal(isRequestEvidenceCollectionEnabled({}), false);
  assert.equal(
    isRequestEvidenceCollectionEnabled({
      SIGNER_REQUEST_EVIDENCE_ENABLED: "true",
    }),
    true,
  );
  assert.equal(
    isRequestEvidenceCollectionEnabled({
      SIGNER_REQUEST_EVIDENCE_ENABLED: "yes",
    }),
    false,
  );
});

test("only attaches CloudFront metadata to existing events when enabled", () => {
  const headers = new Headers({ "cloudfront-viewer-country": "CA" });

  assert.equal(enabledCloudFrontEvidence(headers, {}), undefined);
  assert.deepEqual(
    enabledCloudFrontEvidence(headers, {
      SIGNER_REQUEST_EVIDENCE_ENABLED: "true",
    }),
    { "cloudfront-viewer-country": "CA" },
  );
  assert.equal(
    enabledCloudFrontEvidence(new Headers(), {
      SIGNER_REQUEST_EVIDENCE_ENABLED: "true",
    }),
    undefined,
  );
});

test("removes detailed evidence from ordinary audit logs", () => {
  assert.deepEqual(
    auditLogMetadata({
      cloudFrontEvidence: { "cloudfront-viewer-address": "203.0.113.1:1234" },
      signerId: "signer_1",
    }),
    { signerId: "signer_1" },
  );
});

test("does not duplicate raw request evidence into normal log fields", () => {
  const originalInfo = console.info;
  let output = "";
  console.info = (line?: unknown) => {
    output = String(line);
  };

  try {
    logAuditRecord({
      actorEmail: "signer@example.test",
      actorType: "signer",
      createdAt: 1,
      envelopeId: "env_1",
      event: "email_code_requested",
      id: "event_1",
      ipAddress: "203.0.113.1",
      metadata: {
        cloudFrontEvidence: { "cloudfront-viewer-address": "203.0.113.1:1234" },
        signerId: "signer_1",
      },
      rowHash: "hash",
      sequence: 1,
      trail: "envelope",
      userAgent: "Sensitive UA",
    });
  } finally {
    console.info = originalInfo;
  }

  const record = JSON.parse(output) as Record<string, unknown>;
  assert.equal(record.ipAddress, null);
  assert.equal(record.userAgent, null);
  assert.deepEqual(record.metadata, { signerId: "signer_1" });
});

test("removes detailed evidence from recipient certificate metadata", () => {
  assert.deepEqual(
    redactEvidenceMetadataForRecipients({
      cloudFrontEvidence: { "cloudfront-viewer-address": "203.0.113.1:1234" },
      signerId: "signer_1",
    }),
    { requestEvidenceRecorded: true, signerId: "signer_1" },
  );
});

test("does not publish request evidence through webhooks", () => {
  assert.equal(webhookEventForAuditEvent("document_requested"), null);
  assert.equal(webhookEventForAuditEvent("downloaded"), null);
  assert.equal(webhookEventForAuditEvent("signing_link_opened"), null);
  assert.equal(webhookEventForAuditEvent("email_code_requested"), null);
});

test("labels server document requests and downloads clearly in reports", () => {
  assert.equal(
    auditEventDisplayLabel("document_requested"),
    "Document requested (server delivery)",
  );
  assert.equal(
    auditEventDisplayLabel("downloaded"),
    "Successful file download response served",
  );
  assert.equal(
    auditEventDisplayLabel("signing_link_opened"),
    "Signing link request served",
  );
  assert.equal(
    auditEventDisplayLabel("email_code_requested"),
    "One-time code email requested",
  );
});

test("stores server evidence beside event metadata without client copies", () => {
  assert.deepEqual(
    buildRequestEvidenceMetadata(
      { signerId: "signer_1", sourcePdfSha256: "a".repeat(64) },
      new Headers({ "cloudfront-viewer-country": "CA" }),
    ),
    {
      signerId: "signer_1",
      sourcePdfSha256: "a".repeat(64),
      cloudFrontEvidence: { "cloudfront-viewer-country": "CA" },
    },
  );
  assert.deepEqual(
    buildRequestEvidenceMetadata({ signerId: "signer_1" }, new Headers()),
    { signerId: "signer_1" },
  );
});

test("adds source-document hash and a signed-document hash only when available", () => {
  assert.deepEqual(
    withDocumentHashes({ signerId: "signer_1" }, "source-hash"),
    { signerId: "signer_1", sourceDocumentSha256: "source-hash" },
  );
  assert.deepEqual(
    withDocumentHashes({ signerId: "signer_1" }, "source-hash", null),
    { signerId: "signer_1", sourceDocumentSha256: "source-hash" },
  );
  assert.deepEqual(
    withDocumentHashes({ signerId: "signer_1" }, "source-hash", "signed-hash"),
    {
      signerId: "signer_1",
      sourceDocumentSha256: "source-hash",
      signedDocumentSha256: "signed-hash",
    },
  );
});

test("the sender-authorized envelope timeline exposes expandable request evidence", async () => {
  const page = await readFile(
    resolve(sourceRoot, "app/(app)/envelopes/[id]/page.tsx"),
    "utf8",
  );
  const signingPage = await readFile(
    resolve(sourceRoot, "app/sign/[token]/page.tsx"),
    "utf8",
  );
  const embedSigningPage = await readFile(
    resolve(sourceRoot, "app/embed/sign/[token]/page.tsx"),
    "utf8",
  );
  const shell = await readFile(
    resolve(sourceRoot, "components/envelopes/envelope-detail-shell.tsx"),
    "utf8",
  );
  const privacyDraft = await readFile(
    resolve(sourceRoot, "../docs/signer-request-evidence-disclosure.draft.md"),
    "utf8",
  );
  const signer = await readFile(resolve(sourceRoot, "lib/signing.ts"), "utf8");
  const signingLinkRoute = await readFile(
    resolve(sourceRoot, "app/api/signing/[token]/route.ts"),
    "utf8",
  );
  const emailCodeRoute = await readFile(
    resolve(sourceRoot, "app/api/signing/[token]/verify/email-code/route.ts"),
    "utf8",
  );
  assert.match(
    page,
    /detailRecord = access\s*\? await getEnvelopeDetailDataForUser/,
  );
  assert.match(shell, /<details/);
  assert.match(shell, /requestEvidence/);
  assert.match(privacyDraft, /CloudFront-Viewer-ISP/i);
  assert.match(
    signer,
    /function signerAuditMetadata[\s\S]*?withDocumentHashes\(/,
  );
  assert.match(signer, /sourceDocumentSha256/);
  assert.match(signer, /signedDocumentSha256/);
  assert.match(signer, /event: "signing_link_opened"/);
  assert.match(signer, /isRequestEvidenceCollectionEnabled\(\)/);
  assert.match(signingLinkRoute, /requestHeaders: request\.headers/);
  assert.match(emailCodeRoute, /requestHeaders: request\.headers/);
  assert.match(signer, /event: "email_code_requested"/);
  for (const entryPage of [signingPage, embedSigningPage]) {
    assert.match(entryPage, /const requestHeaders = await headers\(\)/);
    assert.match(entryPage, /requestHeaders,\s*requestMeta:/);
    assert.match(
      entryPage,
      /cloudFrontEvidence: enabledCloudFrontEvidence\(requestHeaders\)/,
    );
  }
  const domain = await readFile(
    resolve(sourceRoot, "lib/types/domain.ts"),
    "utf8",
  );
  const migration = await readFile(
    resolve(
      sourceRoot,
      "../db/migrations/20261202100000_request_evidence_events.sql",
    ),
    "utf8",
  );
  const envelopes = await readFile(
    resolve(sourceRoot, "lib/envelopes.ts"),
    "utf8",
  );
  const logging = await readFile(
    resolve(sourceRoot, "lib/security/logging.ts"),
    "utf8",
  );
  assert.match(domain, /"email_code_requested"/);
  assert.match(migration, /'email_code_requested'/);
  assert.match(envelopes, /email_code_requested: "neutral"/);
  assert.match(envelopes, /case "email_code_requested"/);
  assert.match(logging, /record\.event === "email_code_requested"/);
  const durableEnqueueStart = signer.indexOf(
    "enqueueEmail(",
    signer.indexOf("export async function sendSignerEmailCode"),
  );
  const durableRequestEvent = signer.indexOf(
    "await recordEmailCodeRequest(tx)",
    durableEnqueueStart,
  );
  const nonDurableRequestEvent = signer.indexOf(
    "await recordEmailCodeRequest(database)",
    durableEnqueueStart,
  );
  const directEmailSend = signer.indexOf(
    "await emailService!.send(message)",
    durableEnqueueStart,
  );
  assert.ok(
    durableEnqueueStart >= 0 && durableRequestEvent > durableEnqueueStart,
  );
  assert.ok(
    nonDurableRequestEvent > durableEnqueueStart &&
      directEmailSend > nonDurableRequestEvent,
  );
  assert.ok(
    signer.indexOf('event: "signing_link_opened"') >
      signer.indexOf("const payload = signingPayloadSchema.parse"),
  );
  const signingGetRoute = await readFile(
    resolve(sourceRoot, "app/api/signing/[token]/route.ts"),
    "utf8",
  );
  assert.match(
    signingGetRoute,
    /getSigningPayloadForToken\([\s\S]*?requestHeaders: request\.headers/,
  );
  assert.match(
    signer,
    /event: "signing_link_opened"[\s\S]*?headers: requestHeaders/,
  );
  assert.match(
    signer,
    /signedDocumentSha256:\s*context\.envelope\.signedPdfSha256\s*,/,
  );
  assert.match(
    signer,
    /event: "document_requested"[\s\S]*?sourceDocumentSha256: selected\.sourcePdfHash/,
  );
});

test("exposes the full request metadata in the sender audit CSV evidence column", () => {
  const evidence = {
    "cloudfront-viewer-address": "203.0.113.1:2345",
    "cloudfront-viewer-header-order": "host,user-agent,accept",
    referer: "https://sender.example",
  };

  assert.deepEqual(
    auditCsvRequestEvidence({ cloudFrontEvidence: evidence }),
    evidence,
  );
  assert.equal(auditCsvRequestEvidence({ signerId: "signer_1" }), null);
});

test("keeps CloudFront evidence inside the existing audit hash chain", () => {
  const base = {
    actorEmail: "signer@example.test",
    actorType: "signer",
    createdAt: 100,
    envelopeId: "env_1",
    event: "document_requested",
    id: "event_1",
    ipAddress: null,
    metadata: { cloudFrontEvidence: { "cloudfront-viewer-country": "CA" } },
    sequence: 3,
    userAgent: null,
  };

  assert.notEqual(
    computeAuditRowHash("previous", base),
    computeAuditRowHash("previous", {
      ...base,
      metadata: { cloudFrontEvidence: { "cloudfront-viewer-country": "US" } },
    }),
  );
});

test("attaches server evidence to existing signing events and successful file routes", async () => {
  const existingEventRoutes = [
    "app/api/signing/[token]/route.ts",
    "app/api/signing/[token]/consent/route.ts",
    "app/api/signing/[token]/verify/route.ts",
    "app/api/signing/[token]/verify/email-code/route.ts",
    "app/api/signing/[token]/submit/route.ts",
    "app/api/signing/[token]/approve/route.ts",
    "app/api/signing/[token]/review/route.ts",
    "app/api/signing/[token]/decline/route.ts",
  ];

  for (const path of existingEventRoutes) {
    const source = await readFile(resolve(sourceRoot, path), "utf8");
    assert.match(source, /enabledCloudFrontEvidence\(request\.headers\)/, path);
  }

  const successfulDocumentRoutes = [
    "app/api/signing/[token]/document/route.ts",
    "app/api/envelopes/[id]/document/route.ts",
  ];
  for (const path of successfulDocumentRoutes) {
    const source = await readFile(resolve(sourceRoot, path), "utf8");
    assert.match(
      source,
      /recordRequestEvidence|requestHeaders: request\.headers/,
      path,
    );
  }

  const successfulDownloadRoutes = [
    "app/api/download/[token]/route.ts",
    "app/api/envelopes/[id]/download/route.ts",
    "app/api/v1/envelopes/[id]/files/[file]/route.ts",
  ];
  for (const path of successfulDownloadRoutes) {
    const source = await readFile(resolve(sourceRoot, path), "utf8");
    assert.match(source, /recordRequestEvidence/, path);
    const evidenceGuard = path.includes("api/v1/envelopes/")
      ? /beforeSend:\s*\(\) =>\s*recordRequestEvidence/
      : /response\.ok/;
    assert.match(source, evidenceGuard, path);
  }
});
