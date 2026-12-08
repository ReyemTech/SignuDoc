import assert from "node:assert/strict";
import { test } from "node:test";
import { namedOutputDocuments } from "./document-delivery.ts";
import { collectCompletionFiles } from "./completion-files.ts";
test("download filenames preserve a distinct source whose name already contains a duplicate suffix", () => {
  const names = [
    "contract.pdf",
    "contract.pdf",
    "contract (2).pdf",
    "contract - certificate.pdf",
  ];
  const docs = names.map((sourcePdfFilename, i) => ({
    sourcePdfFilename,
    id: String(i),
  }));
  const named = namedOutputDocuments(docs);
  assert.deepEqual(
    named.map((d) => d.filename),
    [
      "contract.pdf",
      "contract (3).pdf",
      "contract (2).pdf",
      "contract - certificate.pdf",
    ],
  );
  assert.equal(
    new Set(named.flatMap((d) => [d.filename, d.certificateFilename])).size,
    8,
  );
});

test("a packet above the aggregate attachment limit retains every document link", () => {
  const docs = ["a", "b", "c", "d"].map((id) => ({
    id,
    sourcePdfFilename: id + ".pdf",
  }));
  const delivery = collectCompletionFiles(docs, {
    id: "packet",
    title: "Contracts",
  });
  for (const doc of docs)
    delivery.add(doc.id, {
      signedPdf: new Uint8Array(8 * 1024 * 1024),
      recipientCertificate: Uint8Array.of(1),
    });
  assert.deepEqual(delivery.files.attachments, []);
  assert.equal(delivery.files.documents.length, 4);
});

test("a safe source name keeps its original spacing and extension", () => {
  assert.equal(
    namedOutputDocuments([
      { id: "1", sourcePdfFilename: "Résumé  2026.PDF" },
    ])[0].filename,
    "Résumé  2026.PDF",
  );
});
