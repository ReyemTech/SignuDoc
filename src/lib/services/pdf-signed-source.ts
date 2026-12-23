import { PDFDocument, PDFRef } from "pdf-lib";

import { labelFieldAppearanceStreams } from "./pdf-form-appearances.ts";
import {
  appendIncrementalUpdate,
  changedObjects,
  hasSignature,
  PdfUpdateError,
  readTrailer,
  reserveObjectNumbers,
  snapshot,
  type Snapshot,
  type Trailer,
} from "./pdf-incremental.ts";

// A document someone signed digitally before it was uploaded (a bank, the
// other side's e-signing service) keeps that signature valid only while
// the bytes it covers are never rewritten, and a reader finds it only
// while its field is in the form. Saving a document with pdf-lib writes
// the whole file again, and flattening the form removes every field.
//
// So a source that carries a signature is loaded as it is and remembered:
// what is stamped on it and the seal are appended after its own bytes as
// an incremental update, and its form is left as it is. Any other source
// is saved and flattened as before.

type Origin = {
  /** The file as it was uploaded. Kept, because the update goes after it. */
  bytes: Uint8Array;
  /** How every object looked on load, to find what stamping changed. */
  before: Snapshot;
  root: PDFRef;
};

const signedSources = new WeakMap<PDFDocument, Origin>();

/** Whether the file carries a digital signature or a document timestamp. */
export function carriesSignature(bytes: Uint8Array): boolean {
  return hasSignature(bytes);
}

/**
 * Loads a source PDF to be stamped and sealed. One that carries a signature
 * is remembered, so that `saveDocument` appends to its bytes.
 */
export async function loadSourceDocument(
  bytes: Uint8Array,
  { updateMetadata = true }: { updateMetadata?: boolean } = {},
): Promise<PDFDocument> {
  if (!carriesSignature(bytes)) {
    return PDFDocument.load(bytes, { updateMetadata });
  }

  let trailer: Trailer;

  try {
    trailer = readTrailer(bytes);
  } catch (error) {
    if (!(error instanceof PdfUpdateError)) {
      throw error;
    }

    // Nothing can be appended to a file whose end this cannot read. It is
    // saved as a new file, as every source was before, and its signature
    // does not survive that.
    console.warn(
      `[pdf] A signature in the source PDF will not stay valid: ${error.message}`,
    );

    return PDFDocument.load(bytes, { updateMetadata });
  }

  // Loaded without touching its metadata: the update holds only what the
  // stamps and the seal change.
  const document = await PDFDocument.load(bytes, { updateMetadata: false });

  reserveObjectNumbers(document, trailer);
  signedSources.set(document, {
    bytes,
    before: snapshot(document),
    root: PDFRef.of(trailer.root.number, trailer.root.generation),
  });

  return document;
}

/** Whether `loadSourceDocument` kept this document's signatures. */
export function keepsSignatures(document: PDFDocument): boolean {
  return signedSources.has(document);
}

/**
 * Flattens the document's form for the final locked view, unless a
 * signature in the source is being kept: that signature's field would be
 * flattened away with the rest, leaving the signature in the file but no
 * longer part of the document.
 */
export function flattenFormUnlessSigned(document: PDFDocument): void {
  if (keepsSignatures(document)) {
    return;
  }

  try {
    labelFieldAppearanceStreams(document);
    document.getForm().flatten();
  } catch {
    // Many source PDFs have no AcroForm. Stamping still produces the final locked view.
  }
}

/**
 * The document as a PDF file. One loaded from a signed source is the
 * source's own bytes followed by everything that changed since; any other
 * is saved whole.
 */
export async function saveDocument(document: PDFDocument): Promise<Uint8Array> {
  const origin = signedSources.get(document);

  if (!origin) {
    return document.save({ useObjectStreams: false });
  }

  // Embeds what is still waiting to be embedded (fonts), so it is counted.
  await document.flush();

  return appendIncrementalUpdate(
    origin.bytes,
    changedObjects(document, origin.before, origin.root),
  );
}
