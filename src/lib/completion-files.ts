import {
  namedOutputDocuments,
  sanitizeFileNameSegment,
} from "./document-delivery.ts";
import { fitsAsAttachments, type EmailAttachment } from "./services/email.ts";

type DocumentName = { id: string; sourcePdfFilename: string };
export type CompletionFiles = {
  documents: { id: string; filename: string; certificateFilename: string }[];
  attachments: EmailAttachment[];
};

/** Keep at most one message's worth of attachments while sealing the packet. */
export function collectCompletionFiles(
  documents: readonly DocumentName[],
  envelope: { id: string; title: string },
) {
  const multiple = documents.length > 1;
  const names = namedOutputDocuments(documents);
  const stem =
    sanitizeFileNameSegment(envelope.title) || "envelope-" + envelope.id;
  const files: CompletionFiles = {
    documents: multiple
      ? names.map(({ id, filename, certificateFilename }) => ({
          id,
          filename,
          certificateFilename,
        }))
      : [],
    attachments: [],
  };
  let linksOnly = false;
  return {
    files,
    add(
      id: string,
      output: { signedPdf: Uint8Array; recipientCertificate: Uint8Array },
    ) {
      if (linksOnly) return;
      const name = names.find((doc) => doc.id === id);
      if (!name) throw new Error("Unknown completion document.");
      files.attachments.push(
        {
          content: output.signedPdf,
          contentType: "application/pdf",
          filename: multiple ? name.filename : stem + " - signed.pdf",
        },
        {
          content: output.recipientCertificate,
          contentType: "application/pdf",
          filename: multiple
            ? name.certificateFilename
            : stem + " - certificate.pdf",
        },
      );
      if (!fitsAsAttachments(files.attachments)) {
        files.attachments = [];
        linksOnly = true;
      }
    },
  };
}
