import { randomUUID } from "node:crypto";
import { readBodyWithin } from "@/lib/api/body";
import { pendingUploadKeyFor } from "@/lib/api/uploads";
import { isMultiDocumentEnvelopesEnabled } from "@/lib/multi-document-config";
import { MAX_UPLOAD_SIZE_BYTES } from "@/lib/types/domain";
import { NextResponse } from "next/server";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { logRouteError } from "@/lib/security/logging";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import {
  authorizeDirectUpload,
  DirectUploadRequestError,
} from "@/lib/services/direct-upload";
import {
  createStorageService,
  supportsDirectUploads,
} from "@/lib/services/storage";

// Hands the browser a short-lived signed URL for sending one PDF straight to
// Vercel Blob. Called by the Blob SDK from the upload page, never by hand.
export async function POST(request: Request) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const rateLimitResponse = await applyRateLimit({
    category: "direct_upload_authorize",
    key: buildRateLimitKey(["direct-upload", session.user.id]),
    limit: 30,
    request,
    userId: session.user.id,
    windowMs: 10 * 60 * 1000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  try {
    if (!supportsDirectUploads()) {
      if (
        !isMultiDocumentEnvelopesEnabled() ||
        request.headers.get("content-type") !== "application/pdf"
      ) {
        return NextResponse.json(
          { error: "Direct uploads are not available on this install." },
          { status: 404 },
        );
      }
      const body = await readBodyWithin(request, MAX_UPLOAD_SIZE_BYTES);
      if (!body)
        return NextResponse.json(
          { error: "This file exceeds the 20 MB limit." },
          { status: 413 },
        );
      if (new TextDecoder().decode(body.subarray(0, 5)) !== "%PDF-")
        return NextResponse.json(
          { error: "A PDF file is required." },
          { status: 400 },
        );
      const uploadKey = pendingUploadKeyFor(session.user.id, randomUUID());
      if (!uploadKey) throw new Error("Unable to issue upload key.");
      await createStorageService().putObject({
        body,
        contentType: "application/pdf",
        key: uploadKey,
      });
      return NextResponse.json({ uploadKey }, { status: 201 });
    }
    return NextResponse.json(
      await authorizeDirectUpload({
        body: await request.json().catch(() => null),
        request,
        userId: session.user.id,
      }),
    );
  } catch (error) {
    if (error instanceof DirectUploadRequestError) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    logRouteError(error, {
      category: "direct_upload_authorize_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while authorizing a direct upload.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Unable to start the upload." },
      { status: 500 },
    );
  }
}
