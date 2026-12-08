import { truncateToWholeCharacters } from "./text-truncate.ts";

const UNSAFE_FILENAME_CHARACTERS = /[<>:"/\\|?*\u0000-\u001F]+/g;

export function sanitizeFileNameSegment(value: string): string {
  const cleaned = value
    .toWellFormed()
    .trim()
    .replace(UNSAFE_FILENAME_CHARACTERS, " ")
    .replace(/\s+/g, " ")
    .replace(/\.+$/g, "");
  return truncateToWholeCharacters(cleaned, 120).trimEnd().replace(/\.+$/g, "");
}

type DocumentName = { id: string; sourcePdfFilename: string };

export function namedOutputDocuments<T extends DocumentName>(
  documents: readonly T[],
) {
  const canonical = (name: string) => name.normalize("NFC").toLowerCase();
  const originals = documents.map((doc) => {
    const safe = doc.sourcePdfFilename
      .toWellFormed()
      .replace(UNSAFE_FILENAME_CHARACTERS, " ")
      .trim();
    const extension = safe.match(/\.pdf$/i)?.[0] ?? ".pdf";
    const stem =
      truncateToWholeCharacters(safe.replace(/\.pdf$/i, ""), 251).replace(
        /\.+$/g,
        "",
      ) || "Document";
    return { stem, extension };
  });
  const originalNames = new Set(
    originals.map(({ stem, extension }) => canonical(stem + extension)),
  );
  const used = new Set<string>();
  function allocate(stem: string, extension: string, preserveOriginal = false) {
    let filename = stem + extension;
    let index = 2;
    while (
      used.has(canonical(filename)) ||
      (!preserveOriginal && originalNames.has(canonical(filename)))
    ) {
      const suffix = ` (${index})${extension}`;
      index += 1;
      filename = truncateToWholeCharacters(stem, 255 - suffix.length) + suffix;
      preserveOriginal = false;
    }
    used.add(canonical(filename));
    return filename;
  }
  const signed = documents.map((doc, i) => ({
    ...doc,
    filename: allocate(originals[i].stem, originals[i].extension, true),
  }));
  return signed.map((doc) => ({
    ...doc,
    certificateFilename: allocate(
      truncateToWholeCharacters(doc.filename.slice(0, -4), 237) +
        " - certificate",
      ".pdf",
    ),
  }));
}

export function recipientDocumentLinks(
  documents: readonly {
    id: string;
    filename: string;
    certificateFilename: string;
  }[],
  signedUrl: string,
  evidenceUrl: string,
) {
  function urlFor(base: string, id: string) {
    const url = new URL(base);
    url.searchParams.set("documentId", id);
    return url.toString();
  }
  return documents.map(({ id, filename, certificateFilename }) => ({
    id,
    filename,
    certificateFilename,
    signedUrl: urlFor(signedUrl, id),
    evidenceUrl: urlFor(evidenceUrl, id),
  }));
}

export function senderDocumentViews<
  T extends DocumentName & { signedPdfKey?: string | null },
>(
  documents: readonly T[],
  envelopeId: string,
  completed: boolean,
  audience: "browser" | "api",
) {
  return namedOutputDocuments(documents).map((doc) => {
    const ready = completed && Boolean(doc.signedPdfKey);
    const base =
      "/api/envelopes/" +
      encodeURIComponent(envelopeId) +
      "/documents/" +
      encodeURIComponent(doc.id) +
      "/download";
    const api =
      "/api/v1/envelopes/" + encodeURIComponent(envelopeId) + "/files/";
    const query = "?documentId=" + encodeURIComponent(doc.id);
    return {
      id: doc.id,
      sourceFilename: doc.sourcePdfFilename,
      filename: doc.filename,
      sourceStatus: "available" as const,
      outputStatus: ready ? ("available" as const) : ("pending" as const),
      signedUrl: ready
        ? audience === "api"
          ? api + "signed" + query
          : base
        : null,
      certificateUrl: ready
        ? audience === "api"
          ? api + "certificate" + query
          : base + "?type=evidence"
        : null,
    };
  });
}
