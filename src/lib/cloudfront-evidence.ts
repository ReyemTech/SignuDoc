/**
 * Values CloudFront adds to an origin request when the distribution forwards
 * the corresponding viewer headers. The application reads only Request.headers;
 * it never accepts copies from request bodies or query parameters.
 */
const CLOUD_FRONT_EVIDENCE_HEADERS = [
  "cloudfront-viewer-address",
  "cloudfront-viewer-asn",
  "cloudfront-viewer-isp",
  "cloudfront-viewer-country",
  "cloudfront-viewer-country-name",
  "cloudfront-viewer-country-region",
  "cloudfront-viewer-country-region-name",
  "cloudfront-viewer-city",
  "cloudfront-viewer-postal-code",
  "cloudfront-viewer-metro-code",
  "cloudfront-viewer-time-zone",
  "cloudfront-viewer-latitude",
  "cloudfront-viewer-longitude",
  "cloudfront-viewer-tls",
  "cloudfront-viewer-http-version",
  "cloudfront-viewer-ja3-fingerprint",
  "cloudfront-viewer-ja4-fingerprint",
  "cloudfront-viewer-header-order",
  "cloudfront-viewer-header-count",
  "cloudfront-forwarded-proto",
  "cloudfront-is-desktop-viewer",
  "cloudfront-is-mobile-viewer",
  "cloudfront-is-tablet-viewer",
  "cloudfront-is-smarttv-viewer",
  "cloudfront-is-ios-viewer",
  "cloudfront-is-android-viewer",
  "user-agent",
  "accept-language",
  "referer",
  "x-amz-cf-id",
] as const;

const MAX_VALUE_LENGTH = 512;
const MAX_HEADER_ORDER_LENGTH = 7680;
const URL_WITH_CREDENTIALS_OR_PATH = /https?:\/\/[^\s"'<>]+/gi;

function redactUrls(value: string): string {
  return value.replace(URL_WITH_CREDENTIALS_OR_PATH, "[redacted-url]");
}

function sanitizeHeaderValue(name: string, rawValue: string): string | null {
  const value = rawValue.trim();

  if (!value) return null;

  // A Referer is useful as a site origin, but its path can contain signing
  // tokens and query values. Do not retain those URL components.
  if (name === "referer") {
    try {
      const url = new URL(value);
      return `${url.protocol}//${url.host}`.slice(0, MAX_VALUE_LENGTH);
    } catch {
      return null;
    }
  }

  return redactUrls(value).slice(
    0,
    name === "cloudfront-viewer-header-order"
      ? MAX_HEADER_ORDER_LENGTH
      : MAX_VALUE_LENGTH,
  );
}

export function stripCloudFrontEvidence<T extends Record<string, unknown>>(
  metadata: T | null | undefined,
): Omit<T, "cloudFrontEvidence"> | null {
  if (!metadata) return null;
  const safeMetadata = { ...metadata };
  delete safeMetadata.cloudFrontEvidence;
  return safeMetadata as Omit<T, "cloudFrontEvidence">;
}

export function redactEvidenceMetadataForRecipients(
  metadata: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  if (!metadata) return null;
  const safeMetadata = stripCloudFrontEvidence(metadata) ?? {};
  return Object.hasOwn(metadata, "cloudFrontEvidence")
    ? { ...safeMetadata, requestEvidenceRecorded: true }
    : safeMetadata;
}

export function isRequestEvidenceCollectionEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env.SIGNER_REQUEST_EVIDENCE_ENABLED?.trim().toLowerCase() === "true";
}

export function enabledCloudFrontEvidence(
  requestHeaders: Headers,
  env: Record<string, string | undefined> = process.env,
): Record<string, string> | undefined {
  if (!isRequestEvidenceCollectionEnabled(env)) return undefined;
  const evidence = captureCloudFrontEvidence(requestHeaders);
  return Object.keys(evidence).length > 0 ? evidence : undefined;
}

export function captureCloudFrontEvidence(
  requestHeaders: Headers,
): Record<string, string> {
  const evidence: Record<string, string> = {};

  for (const name of CLOUD_FRONT_EVIDENCE_HEADERS) {
    const value = requestHeaders.get(name);
    const sanitized = value === null ? null : sanitizeHeaderValue(name, value);

    if (sanitized !== null) evidence[name] = sanitized;
  }

  return evidence;
}

export function buildRequestEvidenceMetadata(
  metadata: Record<string, unknown> | undefined,
  requestHeaders: Headers,
): Record<string, unknown> {
  const evidence = captureCloudFrontEvidence(requestHeaders);

  return {
    ...metadata,
    ...(Object.keys(evidence).length > 0
      ? { cloudFrontEvidence: evidence }
      : {}),
  };
}

export function withDocumentHashes<T extends Record<string, unknown>>(
  metadata: T,
  sourceDocumentSha256: string,
  signedDocumentSha256?: string | null,
): T & { sourceDocumentSha256: string; signedDocumentSha256?: string } {
  return {
    ...metadata,
    sourceDocumentSha256,
    ...(signedDocumentSha256 ? { signedDocumentSha256 } : {}),
  };
}

export function auditEventDisplayLabel(event: string): string {
  switch (event) {
    case "document_requested":
      return "Document requested (server delivery)";
    case "downloaded":
      return "Successful file download response served";
    case "signing_link_opened":
      return "Signing link request served";
    case "email_code_requested":
      return "One-time code email requested";
    default:
      return event;
  }
}
