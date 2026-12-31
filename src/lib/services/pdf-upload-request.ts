import { NextResponse } from "next/server";
import { z } from "zod";

import {
  discardPendingUpload,
  readPendingUpload,
} from "@/lib/services/pending-uploads";
import {
  createStorageService,
  supportsDirectUploads,
  type StorageService,
} from "@/lib/services/storage";
import { isPendingUploadKey } from "@/lib/services/storage-keys";
import { MAX_REQUEST_BODY_BYTES } from "@/lib/types/domain";

// A request that brings a PDF and a name for what is made from it: a new
// envelope ("title") or a new template ("name"). The PDF either comes in
// the request itself, as a form, or was sent by the browser straight to
// storage, and the request names where it put it.

export type UploadedSourcePdf = {
  body: Uint8Array;
  contentType: string;
  filename: string;
};

export type PdfUploadRequest = {
  /** Removes a pending direct upload. Call it whatever happens. */
  cleanUp: () => Promise<void>;
  /** The text given with the PDF, checked against the caller's schema. */
  label: string;
  readSourcePdf: () => Promise<UploadedSourcePdf>;
};

type PdfUploadRequestOptions = {
  /** Said when the request cannot be read and nothing more exact can be. */
  invalidMessage: string;
  /** The form or JSON key of the text that comes with the PDF. */
  labelKey: string;
  labelSchema: z.ZodType<string>;
  userId: string;
};

function invalidRequest(message: string) {
  return NextResponse.json({ error: message }, { status: 400 });
}

/**
 * Reads the PDF and its label from a request, or answers with what is
 * wrong with it.
 */
export async function readPdfUploadRequest(
  request: Request,
  options: PdfUploadRequestOptions,
): Promise<PdfUploadRequest | Response> {
  const isDirectUpload = (request.headers.get("content-type") ?? "")
    .toLowerCase()
    .includes("application/json");

  return isDirectUpload
    ? readDirectUploadRequest(request, options)
    : readFormRequest(request, options);
}

// The PDF arrives in the request itself. Used with local storage; on Vercel
// a request this size would be refused before it reached the app.
async function readFormRequest(
  request: Request,
  { invalidMessage, labelKey, labelSchema }: PdfUploadRequestOptions,
): Promise<PdfUploadRequest | Response> {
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

  const parsedLabel = labelSchema.safeParse(formData.get(labelKey));
  const uploadedFile = formData.get("file");

  if (!parsedLabel.success) {
    return invalidRequest(
      parsedLabel.error.issues[0]?.message ?? invalidMessage,
    );
  }

  if (!(uploadedFile instanceof File)) {
    return invalidRequest("A PDF file is required.");
  }

  return {
    cleanUp: async () => undefined,
    label: parsedLabel.data,
    readSourcePdf: async () => ({
      body: new Uint8Array(await uploadedFile.arrayBuffer()),
      contentType: uploadedFile.type,
      filename: uploadedFile.name,
    }),
  };
}

// The browser has already sent the PDF straight to storage and names where
// it put it. The file is read back and validated like any other upload, and
// the pending copy is deleted whether or not anything comes out of it.
async function readDirectUploadRequest(
  request: Request,
  { invalidMessage, labelKey, labelSchema, userId }: PdfUploadRequestOptions,
): Promise<PdfUploadRequest | Response> {
  if (!supportsDirectUploads()) {
    return invalidRequest("Direct uploads are not available on this install.");
  }

  const parsedRequest = z
    .object({
      filename: z.string().trim().min(1).max(255),
      [labelKey]: labelSchema,
      uploadKey: z.string().min(1).max(512),
    })
    .safeParse(await request.json().catch(() => null));

  if (!parsedRequest.success) {
    const issue = parsedRequest.error.issues[0];

    return invalidRequest(
      issue?.path[0] === labelKey ? issue.message : invalidMessage,
    );
  }

  const filename = parsedRequest.data.filename as string;
  const label = parsedRequest.data[labelKey] as string;
  const uploadKey = parsedRequest.data.uploadKey as string;

  // Checked here as well as on read, so that nothing outside the user's
  // own pending folder can ever be handed to cleanUp.
  if (!isPendingUploadKey(uploadKey, userId)) {
    return invalidRequest("Invalid upload reference.");
  }

  // Created on first use, inside the caller's error handling.
  let storageService: StorageService | undefined;

  return {
    cleanUp: async () => {
      if (storageService) {
        await discardPendingUpload({ key: uploadKey, storageService });
      }
    },
    label,
    readSourcePdf: async () => {
      storageService = createStorageService();

      return {
        body: await readPendingUpload({
          key: uploadKey,
          storageService,
          userId,
        }),
        contentType: "application/pdf",
        filename,
      };
    },
  };
}
