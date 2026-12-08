import { NextResponse } from "next/server";
import { ZodError } from "zod";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { getDb } from "@/lib/db/connection";
import { createDownloadResponse } from "@/lib/download-response";
import {
  DownloadAccessError,
  DocumentSelectionRequired,
  getSenderEnvelopeDownload,
} from "@/lib/downloads";
import { downloadRequestSchema } from "@/lib/schemas/envelope";
import { resolveEnvelopeViewerAccess } from "@/lib/envelope-access";
import { logRouteError } from "@/lib/security/logging";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { recordSystemAuditEvent } from "@/lib/services/system-audit";
import { recordRequestEvidence } from "@/lib/services/request-evidence";

type EnvelopeDownloadRouteContext = {
  params: Promise<{
    id: string;
    documentId?: string;
  }>;
};

function getDownloadType(request: Request) {
  const requestUrl = new URL(request.url);

  return requestUrl.searchParams.get("type");
}

export async function GET(
  request: Request,
  context: EnvelopeDownloadRouteContext,
) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const { id, documentId } = await context.params;

  try {
    const { type } = downloadRequestSchema.parse({
      type: getDownloadType(request) ?? (documentId ? "signed" : undefined),
    });
    // Its sender's, or, once sent, a teammate's or any administrator's.
    const access = await resolveEnvelopeViewerAccess(
      session.user.id,
      id,
      getDb(),
    );
    const download = await getSenderEnvelopeDownload(
      access?.ownerUserId ?? session.user.id,
      id,
      type,
      {
        database: getDb(),
        documentId,
      },
    );

    if (access && !access.viewerIsOwner) {
      // An administrator or a teammate taking a copy of someone else's
      // document is on record in the install's audit trail. No record, no
      // file.
      await recordSystemAuditEvent({
        actorEmail: session.user.email,
        actorUserId: session.user.id,
        event: "envelope_file_downloaded",
        ipAddress: getClientIpAddress(request.headers),
        metadata: {
          envelopeId: id,
          ...(download.documentId ? { documentId: download.documentId } : {}),
          file: type,
          ownerEmail: access.ownerEmail,
          ownerUserId: access.ownerUserId,
        },
        targetUserId: access.ownerUserId,
        userAgent: request.headers.get("user-agent"),
      });
    }

    const response = await createDownloadResponse(download);

    if (response.ok) {
      await recordRequestEvidence({
        actorEmail: session.user.email,
        actorType: "sender",
        envelopeId: download.envelopeId,
        event: "downloaded",
        headers: request.headers,
        ipAddress: getClientIpAddress(request.headers),
        metadata: {
          documentId: download.documentId,
          fileSha256: download.fileSha256 ?? null,
          fileType: download.fileType,
          signedDocumentSha256: download.signedDocumentSha256 ?? null,
          sourceDocumentSha256: download.sourceDocumentSha256,
          viewerUserId: session.user.id,
        },
        userAgent: request.headers.get("user-agent"),
      });
    }

    return response;
  } catch (error) {
    if (error instanceof DocumentSelectionRequired)
      return NextResponse.json(
        {
          documents: error.documents.map((doc) => ({
            ...doc,
            signedUrl: `/api/envelopes/${encodeURIComponent(id)}/documents/${encodeURIComponent(doc.id)}/download`,
            certificateUrl: `/api/envelopes/${encodeURIComponent(id)}/documents/${encodeURIComponent(doc.id)}/download?type=evidence`,
          })),
        },
        { headers: { "cache-control": "private, no-store" } },
      );
    if (error instanceof ZodError) {
      const issue = error.issues[0];

      return NextResponse.json(
        { error: issue?.message ?? "Invalid download request." },
        { status: 400 },
      );
    }

    if (error instanceof DownloadAccessError) {
      return NextResponse.json(
        { error: error.message },
        {
          headers: {
            "cache-control": "private, no-store",
          },
          status: error.statusCode,
        },
      );
    }

    logRouteError(error, {
      category: "sender_envelope_download_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while generating a sender download.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Unable to start this download." },
      {
        headers: {
          "cache-control": "private, no-store",
        },
        status: 500,
      },
    );
  }
}
