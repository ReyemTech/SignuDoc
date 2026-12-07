import { NextResponse } from "next/server";
import { z } from "zod";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import {
  buildCreateEnvelopeResponse,
  createDraftEnvelope,
  EnvelopeMutationError,
  type DraftPdfSource,
} from "@/lib/envelopes";
import { readBodyWithin, MAX_JSON_BODY_BYTES } from "@/lib/api/body";
import { isMultiDocumentEnvelopesEnabled } from "@/lib/multi-document-config";
import { getDb } from "@/lib/db/connection";
import { envelopeTitleSchema } from "@/lib/schemas/common";
import { logRouteError } from "@/lib/security/logging";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { DocumentImportError } from "@/lib/services/document-import";
import {
  withPendingUploadSources,
  PendingUploadError,
} from "@/lib/services/pending-uploads";
import {
  createStorageService,
  supportsDirectUploads,
} from "@/lib/services/storage";
import { isPendingUploadKey } from "@/lib/services/storage-keys";
import { MAX_REQUEST_BODY_BYTES } from "@/lib/types/domain";

export async function POST(request: Request) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  const rateLimitResponse = await applyRateLimit({
    category: "draft_envelope_create",
    key: buildRateLimitKey(["draft-create", session.user.id]),
    limit: 20,
    request,
    userId: session.user.id,
    windowMs: 10 * 60 * 1000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const isDirectUpload = (request.headers.get("content-type") ?? "")
    .toLowerCase()
    .includes("application/json");
  const draftRequest = isDirectUpload
    ? await readDirectUploadRequest(request, session.user.id)
    : await readFormRequest(request);

  if (draftRequest instanceof Response) {
    return draftRequest;
  }

  try {
    const create = (documents: DraftPdfSource[]) =>
      createDraftEnvelope(
        session.user.id,
        {
          documents,
          title: draftRequest.title,
        },
        { database: getDb() },
      );
    const result =
      "uploads" in draftRequest
        ? await withPendingUploadSources(
            session.user.id,
            draftRequest.uploads,
            createStorageService(),
            create,
            { discardAfterFailure: () => true },
          )
        : await create([draftRequest.source]);
    return NextResponse.json(buildCreateEnvelopeResponse(result), {
      status: 201,
    });
  } catch (error) {
    if (error instanceof EnvelopeMutationError)
      return NextResponse.json(
        { error: error.message },
        { status: error.statusCode },
      );
    if (
      error instanceof DocumentImportError ||
      error instanceof PendingUploadError
    ) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    logRouteError(error, {
      category: "draft_envelope_create_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while creating a draft envelope.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Unable to create the draft envelope." },
      { status: 500 },
    );
  }
}

type DraftRequest = { title: string } & (
  { source: DraftPdfSource } | { uploads: { key: string; filename: string }[] }
);

function invalidRequest(message = "Invalid envelope request.") {
  return NextResponse.json({ error: message }, { status: 400 });
}

// The PDF arrives in the request itself. Used with local storage; on Vercel
// a request this size would be refused before it reached the app.
async function readFormRequest(
  request: Request,
): Promise<DraftRequest | Response> {
  // A body over the limit is cut short before it gets here, so it could
  // only fail to parse. Say why instead.
  const declaredLength = Number(request.headers.get("content-length"));

  if (declaredLength > MAX_REQUEST_BODY_BYTES) {
    return NextResponse.json(
      { error: "This file exceeds the 20 MB limit." },
      { status: 413 },
    );
  }

  const formData = await request.formData().catch(() => null);

  if (!formData) {
    return invalidRequest(
      "The upload could not be read. Choose the PDF again and retry.",
    );
  }

  const parsedTitle = envelopeTitleSchema.safeParse(formData.get("title"));
  const uploadedFile = formData.get("file");

  if (!parsedTitle.success) {
    return invalidRequest(parsedTitle.error.issues[0]?.message);
  }

  if (formData.getAll("file").length > 1)
    return invalidRequest("Use one upload reference per PDF.");
  if (!(uploadedFile instanceof File)) {
    return invalidRequest("A PDF file is required.");
  }

  return {
    source: {
      body: async () => new Uint8Array(await uploadedFile.arrayBuffer()),
      contentType: uploadedFile.type,
      filename: uploadedFile.name,
    },
    title: parsedTitle.data,
  };
}

const uploadedDocument = z
  .object({
    filename: z.string().trim().min(1).max(255),
    uploadKey: z.string().min(1).max(512),
  })
  .strict();
const directUploadRequestSchema = z.union([
  uploadedDocument.extend({ title: envelopeTitleSchema }),
  z
    .object({
      title: envelopeTitleSchema,
      documents: z.array(uploadedDocument).min(1),
    })
    .strict(),
]);

async function readDirectUploadRequest(
  request: Request,
  userId: string,
): Promise<DraftRequest | Response> {
  if (!supportsDirectUploads() && !isMultiDocumentEnvelopesEnabled()) {
    return invalidRequest("Direct uploads are not available on this install.");
  }
  const raw = await readBodyWithin(request, MAX_JSON_BODY_BYTES);
  if (!raw)
    return NextResponse.json(
      { error: "The upload list is too large." },
      { status: 413 },
    );
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder().decode(raw));
  } catch {
    return invalidRequest();
  }
  const parsed = directUploadRequestSchema.safeParse(data);
  if (!parsed.success) return invalidRequest();
  const documents =
    "documents" in parsed.data ? parsed.data.documents : [parsed.data];
  if (documents.some((doc) => !isPendingUploadKey(doc.uploadKey, userId)))
    return invalidRequest("Invalid upload reference.");
  return {
    title: parsed.data.title,
    uploads: documents.map(({ filename, uploadKey }) => ({
      filename,
      key: uploadKey,
    })),
  };
}
