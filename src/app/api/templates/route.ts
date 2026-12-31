import { NextResponse } from "next/server";
import { z, ZodError } from "zod";

import { requireVerifiedSenderSession } from "@/lib/auth/route-session";
import { getDb } from "@/lib/db/connection";
import { logRouteError } from "@/lib/security/logging";
import {
  applyRateLimit,
  buildRateLimitKey,
} from "@/lib/security/route-controls";
import { getClientIpAddress, getRequestPathname } from "@/lib/security/request";
import { DocumentImportError } from "@/lib/services/document-import";
import { PendingUploadError } from "@/lib/services/pending-uploads";
import { readPdfUploadRequest } from "@/lib/services/pdf-upload-request";
import { createTemplateFromUpload } from "@/lib/template-editing";
import { TemplateError } from "@/lib/templates";
import {
  TEMPLATE_NAME_MAX_LENGTH,
  TEMPLATE_NAME_REQUIRED_MESSAGE,
  TEMPLATE_NAME_TOO_LONG_MESSAGE,
} from "@/lib/upload-validation";

// Starts a template from a PDF, without an envelope. The roles and fields
// are set up on the steps that follow (src/lib/template-editing.ts).

const templateNameInputSchema = z
  .string({ error: TEMPLATE_NAME_REQUIRED_MESSAGE })
  .trim()
  .min(1, TEMPLATE_NAME_REQUIRED_MESSAGE)
  .max(TEMPLATE_NAME_MAX_LENGTH, TEMPLATE_NAME_TOO_LONG_MESSAGE);

export async function POST(request: Request) {
  const sessionResult = await requireVerifiedSenderSession(request);

  if (sessionResult instanceof Response) {
    return sessionResult;
  }

  const session = sessionResult;
  // The same allowance as saving a template from an envelope.
  const rateLimitResponse = await applyRateLimit({
    category: "template_save",
    key: buildRateLimitKey(["template-save", session.user.id]),
    limit: 20,
    request,
    userId: session.user.id,
    windowMs: 10 * 60 * 1000,
  });

  if (rateLimitResponse) {
    return rateLimitResponse;
  }

  const uploadRequest = await readPdfUploadRequest(request, {
    invalidMessage: "Invalid template request.",
    labelKey: "name",
    labelSchema: templateNameInputSchema,
    userId: session.user.id,
  });

  if (uploadRequest instanceof Response) {
    return uploadRequest;
  }

  try {
    const template = await createTemplateFromUpload(
      session.user.id,
      {
        name: uploadRequest.label,
        sourcePdf: await uploadRequest.readSourcePdf(),
      },
      { database: getDb() },
    );

    return NextResponse.json(
      {
        name: template.name,
        redirectPath: `/templates/${encodeURIComponent(template.id)}/roles`,
        templateId: template.id,
      },
      { status: 201 },
    );
  } catch (error) {
    if (
      error instanceof DocumentImportError ||
      error instanceof PendingUploadError
    ) {
      return NextResponse.json({ error: error.message }, { status: 400 });
    }

    if (error instanceof ZodError) {
      return NextResponse.json(
        { error: error.issues[0]?.message ?? "Invalid template request." },
        { status: 400 },
      );
    }

    if (error instanceof TemplateError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.statusCode },
      );
    }

    logRouteError(error, {
      category: "template_create_failure",
      ipAddress: getClientIpAddress(request.headers),
      message: "Unexpected failure while creating a template from a PDF.",
      path: getRequestPathname(request),
      userId: session.user.id,
    });

    return NextResponse.json(
      { error: "Unable to create the template." },
      { status: 500 },
    );
  } finally {
    await uploadRequest.cleanUp();
  }
}
