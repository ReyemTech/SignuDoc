import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
  type PDFImage,
  type PDFPage,
} from "pdf-lib";

import type { FieldRecord } from "../schemas/field.ts";
import { normalizedRectToPdfRect } from "../utils/pdf-coords.ts";
import { shouldStampField, stampFieldValue } from "./pdf-finalize.ts";
import { embedTextFaces } from "./pdf-fonts.ts";
import {
  displayedRectToUserSpaceBox,
  fieldOnDisplayedPage,
  getDisplayedPageGeometry,
  type StoredPageSize,
} from "./pdf-page-geometry.ts";
import {
  appendIncrementalUpdate,
  changedObjects,
  digestOfRanges,
  prepareSignedUpdate,
  readTrailer,
  reserveObjectNumbers,
  signaturePlaceholder,
  snapshot,
} from "./pdf-incremental.ts";
import {
  flattenFormUnlessSigned,
  loadSourceDocument,
  saveDocument,
} from "./pdf-signed-source.ts";
import type { StorageService } from "./storage.ts";

// Revisions for documents each signer signs with their own certificate.
//
// The document is prepared once (revision 0). Then each signer's turn adds
// one revision on top: their field values as locked annotations, and their
// signature field with a signature over the whole file so far. Nothing an
// earlier signer signed changes, so every signature stays valid, and a PDF
// reader can show the document as each signer saw it. The organization's
// seal and long-term validation go on last, the same way.
//
// Revisions are written with pdf-lib for drawing, then only the objects it
// added or changed are appended, by hand, as an incremental update.

/** Room for a signer's CMS: certificate chain, timestamp and some spare. */
export const SIGNER_SIGNATURE_BYTES = 32_768;

/** Print, read only, locked, contents locked. */
const LOCKED_ANNOTATION_FLAGS = 4 | 64 | 128 | 512;

/** Print, locked: a signature widget. */
const SIGNATURE_WIDGET_FLAGS = 4 | 128;

function pdfDate(date: Date): string {
  return `D:${date.toISOString().replace(/[-:T]/g, "").slice(0, 14)}Z`;
}

function textString(value: string): string {
  return PDFHexString.fromText(value).toString();
}

export type RevisionSignature = {
  contactInfo?: string;
  /** Bytes kept for the CMS. */
  contentsBytes?: number;
  /** The signature field's name, unique in the document. */
  fieldName: string;
  location?: string;
  name?: string;
  reason?: string;
  signingTime: Date;
};

export type RevisionEditContext = {
  document: PDFDocument;
  /** Sets where the signature's widget shows, and what it shows. */
  placeSignature: (widget: {
    appearance?: PDFRef;
    page: PDFPage;
    rect: [number, number, number, number];
  }) => void;
};

/**
 * Appends one revision: what `edit` draws, and, with `signature`, a
 * signature field whose value is still to be signed. Returns the prepared
 * file and the parts of it the signature must cover; `fillSignature` puts the
 * CMS in. Without `signature` the file comes back complete.
 */
/**
 * `wanted`, or "wanted (2)", "wanted (3)" and so on when a field already
 * has that name: a source that was signed before (a SignuDoc file uploaded
 * again, say) can hold a field by the same name, and two may not share one.
 */
function freeFieldName(document: PDFDocument, wanted: string): string {
  const fields = document.catalog
    .lookupMaybe(PDFName.of("AcroForm"), PDFDict)
    ?.lookupMaybe(PDFName.of("Fields"), PDFArray);
  const taken = new Set<string>();

  for (let index = 0; index < (fields?.size() ?? 0); index += 1) {
    const name = fields!
      .lookupMaybe(index, PDFDict)
      ?.lookupMaybe(PDFName.of("T"), PDFString, PDFHexString)
      ?.decodeText();

    if (name !== undefined) {
      taken.add(name);
    }
  }

  let name = wanted;

  for (let number = 2; taken.has(name); number += 1) {
    name = `${wanted} (${String(number)})`;
  }

  return name;
}

export async function appendRevision(
  bytes: Uint8Array,
  {
    edit,
    signature,
  }: {
    edit?: (context: RevisionEditContext) => Promise<void>;
    signature?: RevisionSignature;
  },
): Promise<{
  bytes: Uint8Array;
  signedRanges: readonly Uint8Array[] | null;
}> {
  const document = await PDFDocument.load(bytes, { updateMetadata: false });
  const trailer = readTrailer(bytes);

  reserveObjectNumbers(document, trailer);

  const root = PDFRef.of(trailer.root.number, trailer.root.generation);
  const before = snapshot(document);
  // Its number is taken now; the dictionary itself is written by hand.
  const signatureRef = signature ? document.context.nextRef() : null;
  let widget: {
    appearance?: PDFRef;
    page: PDFPage;
    rect: [number, number, number, number];
  } | null = null;

  await edit?.({
    document,
    placeSignature: (placed) => {
      widget = placed;
    },
  });

  if (signature && signatureRef) {
    const placed: {
      appearance?: PDFRef;
      page: PDFPage;
      rect: [number, number, number, number];
    } = widget ?? { page: document.getPage(0), rect: [0, 0, 0, 0] };
    const field = document.context.obj({
      F: SIGNATURE_WIDGET_FLAGS,
      FT: "Sig",
      P: placed.page.ref,
      Rect: placed.rect,
      Subtype: "Widget",
      T: PDFHexString.fromText(freeFieldName(document, signature.fieldName)),
      Type: "Annot",
      V: signatureRef,
    });

    if (placed.appearance) {
      field.set(
        PDFName.of("AP"),
        document.context.obj({ N: placed.appearance }),
      );
    }

    const fieldRef = document.context.register(field);
    const acroForm = document.catalog.getOrCreateAcroForm();
    const flags = acroForm.dict.lookupMaybe(PDFName.of("SigFlags"), PDFNumber);

    placed.page.node.addAnnot(fieldRef);
    acroForm.addField(fieldRef);
    acroForm.dict.set(
      PDFName.of("SigFlags"),
      PDFNumber.of((flags?.asNumber() ?? 0) | 3),
    );
  }

  await document.flush();

  const objects = changedObjects(document, before, root);

  if (!signature || !signatureRef) {
    return {
      bytes: appendIncrementalUpdate(bytes, objects),
      signedRanges: null,
    };
  }

  const entries = [
    "/Type /Sig",
    "/Filter /Adobe.PPKLite",
    "/SubFilter /ETSI.CAdES.detached",
    `/M (${pdfDate(signature.signingTime)})`,
    ...(signature.name ? [`/Name ${textString(signature.name)}`] : []),
    ...(signature.reason ? [`/Reason ${textString(signature.reason)}`] : []),
    ...(signature.location
      ? [`/Location ${textString(signature.location)}`]
      : []),
    ...(signature.contactInfo
      ? [`/ContactInfo ${textString(signature.contactInfo)}`]
      : []),
    signaturePlaceholder(signature.contentsBytes ?? SIGNER_SIGNATURE_BYTES),
  ];

  objects.push({
    body: Buffer.from(`<<\n${entries.join("\n")}\n>>`, "latin1"),
    ref: {
      generation: signatureRef.generationNumber,
      number: signatureRef.objectNumber,
    },
  });

  const prepared = prepareSignedUpdate(bytes, objects);

  return { bytes: prepared.bytes, signedRanges: prepared.signedRanges };
}

/** SHA-256 of what a signature covers, as a CMS's messageDigest holds it. */
export function signedContentDigest(
  signedRanges: readonly Uint8Array[],
): Buffer {
  return digestOfRanges(signedRanges);
}

/**
 * Revision 0: the source document, with any form it had flattened, saved
 * so that later revisions can be added to it (a classic cross-reference
 * table). Nothing is signed yet. A source that carries a signature is
 * returned as it is: saving it again would break that signature.
 */
export async function prepareRevisionZero(
  source: Uint8Array,
): Promise<Uint8Array> {
  const document = await loadSourceDocument(source, { updateMetadata: false });

  flattenFormUnlessSigned(document);

  return saveDocument(document);
}

/**
 * One signer's revision: each of their field values drawn into its own
 * appearance, shown by a locked annotation over the field, and their first
 * signature field as the visible widget of their signature.
 *
 * `images` holds drawn signatures by key, since they are not stored yet.
 */
export async function prepareSignerRevision(
  base: Uint8Array,
  {
    fields,
    images,
    pages,
    signature,
  }: {
    fields: readonly FieldRecord[];
    images: ReadonlyMap<string, Uint8Array>;
    /** The envelope's stored page sizes, which fields were placed against. */
    pages: readonly StoredPageSize[];
    signature: RevisionSignature;
  },
): Promise<{ bytes: Uint8Array; digest: Buffer }> {
  const imageStore = {
    getObject: async (key: string) => {
      const body = images.get(key);

      if (!body) {
        throw new Error(`The image ${key} is missing.`);
      }

      return { body };
    },
  } as unknown as StorageService;
  const prepared = await appendRevision(base, {
    edit: async ({ document, placeSignature }) => {
      const faces = await embedTextFaces(
        document,
        [fields.map((field) => field.value)],
        {
          signature: fields.some(
            (field) =>
              (field.type === "signature" || field.type === "initials") &&
              field.inputMethod !== "drawn",
          ),
        },
      );
      const imageCache = new Map<string, PDFImage>();
      const storedPages = new Map(pages.map((page) => [page.pageNumber, page]));
      let signaturePlaced = false;

      for (const placedField of fields.filter(shouldStampField)) {
        const page = document.getPage(placedField.page - 1);
        const geometry = getDisplayedPageGeometry(page);
        const field = fieldOnDisplayedPage(
          placedField,
          storedPages.get(placedField.page),
          geometry,
        );
        // Where the field is in the page's own coordinates, which is what
        // the annotation's rectangle is given in.
        const box = displayedRectToUserSpaceBox(
          normalizedRectToPdfRect(field, geometry),
          geometry,
        );
        // Drawn on a page of its own, then taken as a form XObject cut to
        // the field, so the original page's content is never touched. It
        // is drawn with the original page's geometry, so the value is in
        // the same place and turned the same way as it would be there.
        const scratch = document.addPage([geometry.widthPt, geometry.heightPt]);

        await stampFieldValue(
          field,
          scratch,
          { auditRegular: faces.regular, signature: faces.signature },
          imageCache,
          document,
          imageStore,
          geometry,
        );

        const embedded = await document.embedPage(scratch, box);

        document.removePage(document.getPageCount() - 1);

        const annotationRect: [number, number, number, number] = [
          box.left,
          box.bottom,
          box.right,
          box.top,
        ];

        if (field.type === "signature" && !signaturePlaced) {
          signaturePlaced = true;
          placeSignature({
            appearance: embedded.ref,
            page,
            rect: annotationRect,
          });
          continue;
        }

        const annotation = document.context.register(
          document.context.obj({
            AP: { N: embedded.ref },
            F: LOCKED_ANNOTATION_FLAGS,
            NM: PDFHexString.fromText(`signudoc-field-${field.id ?? "field"}`),
            Rect: annotationRect,
            Subtype: "Stamp",
            Type: "Annot",
          }),
        );

        page.node.addAnnot(annotation);
      }
    },
    signature,
  });

  return {
    bytes: prepared.bytes,
    digest: signedContentDigest(prepared.signedRanges!),
  };
}
