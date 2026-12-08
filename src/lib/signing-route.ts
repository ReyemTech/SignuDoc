import { NextResponse } from "next/server";

import {
  readCookie,
  verifiedMethodsFromCookies,
  type SignerCheckMethod,
} from "./signer-checks.ts";
import {
  approveSigningForToken,
  completeReadOnlyReviewForToken,
  SigningAccessError,
  SigningMutationError,
  SigningVerificationRequiredError,
  type SigningRequestMeta,
} from "./signing.ts";
import { ZodError } from "zod";
import { getDb } from "./db/connection.ts";
import { logRouteError } from "./security/logging.ts";
import {
  applyPublicLinkRateLimit,
  buildRateLimitKey,
} from "./security/route-controls.ts";
import { getClientIpAddress, getRequestUserAgent } from "./security/request.ts";
import { readLimitedBody } from "./utils/limited-body.ts";

/** The extra signer checks this request's browser has passed for the link. */
export function verifiedMethodsForRequest(
  token: string,
  request: Request,
): SignerCheckMethod[] {
  const cookieHeader = request.headers.get("cookie");

  return verifiedMethodsFromCookies(token, (name) =>
    readCookie(cookieHeader, name),
  );
}

export function verificationRequiredResponse(
  error: SigningVerificationRequiredError,
) {
  return NextResponse.json(
    {
      ...error.details,
      error: error.message,
      state: "verification-required",
    },
    {
      headers: { "cache-control": "private, no-store" },
      status: error.statusCode,
    },
  );
}

const NO_STORE = { "cache-control": "private, no-store" };

const MAX_ACKNOWLEDGMENT_BYTES = 4 * 1024;

/** The JSON body, or null when it is too large or not JSON. */
async function readAcknowledgmentBody(request: Request): Promise<unknown> {
  const body = await readLimitedBody(request, MAX_ACKNOWLEDGMENT_BYTES).catch(
    () => null,
  );

  if (!body) {
    return null;
  }

  try {
    return JSON.parse(new TextDecoder().decode(body)) as unknown;
  } catch {
    return null;
  }
}

export async function acknowledgeSigningRequest(
  request: Request,
  token: string,
  action: "review" | "approval",
  cloudFrontEvidence: SigningRequestMeta["cloudFrontEvidence"],
) {
  const submit =
    action === "review"
      ? completeReadOnlyReviewForToken
      : approveSigningForToken;
  const rateLimitResponse = await applyPublicLinkRateLimit({
    category: "signing_submit",
    key: buildRateLimitKey([
      "signing-submit",
      token,
      getClientIpAddress(request.headers) ?? "unknown",
    ]),
    limit: 10,
    request,
    windowMs: 10 * 60 * 1000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const body = await readAcknowledgmentBody(request);

  try {
    const payload = await submit(token, body, {
      database: getDb(),
      requestMeta: {
        cloudFrontEvidence,
        ipAddress: getClientIpAddress(request.headers),
        userAgent: getRequestUserAgent(request.headers),
      },
      verifiedMethods: verifiedMethodsForRequest(token, request),
    });

    return NextResponse.json(payload, { headers: NO_STORE, status: 200 });
  } catch (error) {
    if (error instanceof ZodError) {
      return NextResponse.json(
        { error: error.issues[0]?.message ?? `Invalid ${action}.` },
        { headers: NO_STORE, status: 400 },
      );
    }

    if (error instanceof SigningVerificationRequiredError) {
      return verificationRequiredResponse(error);
    }

    if (error instanceof SigningAccessError) {
      return NextResponse.json(
        { error: error.message, state: error.state },
        { headers: NO_STORE, status: error.statusCode },
      );
    }

    if (error instanceof SigningMutationError) {
      return NextResponse.json(
        { error: error.message },
        { headers: NO_STORE, status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "signing_submit_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: `Unable to record document ${action}.`,
      path: request.url,
    });

    return NextResponse.json(
      { error: `Unable to record the ${action}.` },
      { headers: NO_STORE, status: 500 },
    );
  }
}
