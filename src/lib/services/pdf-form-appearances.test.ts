import assert from "node:assert/strict";
import test from "node:test";

import { PDFArray, PDFDict, PDFDocument, PDFName, PDFStream } from "pdf-lib";

import type { EnvelopeRecord } from "../schemas/envelope.ts";
import { renderFinalizedEnvelopePdf } from "./pdf-finalize.ts";
import { labelFieldAppearanceStreams } from "./pdf-form-appearances.ts";
import { prepareRevisionZero } from "./pdf-revision.ts";
import { sha256Hex } from "./pdf-seal.ts";
import type { StorageService } from "./storage.ts";

// A filled form whose appearance stream lacks /Type and /Subtype, as some
// PDF programs write it.
async function formWithUnlabelledAppearance({
  keepBBox = true,
}: { keepBBox?: boolean } = {}): Promise<Uint8Array> {
  const document = await PDFDocument.create();
  const page = document.addPage([300, 200]);
  const field = document.getForm().createTextField("customer");
  field.setText("KEEP ME");
  field.addToPage(page, { x: 20, y: 100, width: 200, height: 24 });
  document.getForm().updateFieldAppearances();

  const appearances = field.acroField
    .getWidgets()[0]
    .dict.lookup(PDFName.of("AP"), PDFDict);
  const normal = appearances.lookup(PDFName.of("N"), PDFStream);
  normal.dict.delete(PDFName.of("Type"));
  normal.dict.delete(PDFName.of("Subtype"));
  if (!keepBBox) {
    normal.dict.delete(PDFName.of("BBox"));
  }

  return document.save();
}

// Readers draw only Form XObjects, so this counts what a flattened page shows.
function formXObjectsOnFirstPage(document: PDFDocument): number {
  const xObjects = document
    .getPage(0)
    .node.Resources()
    ?.lookup(PDFName.of("XObject"), PDFDict);

  return (xObjects?.values() ?? [])
    .map((value) => document.context.lookup(value))
    .filter(
      (value) =>
        value instanceof PDFStream &&
        value.dict.get(PDFName.of("Subtype")) === PDFName.of("Form"),
    ).length;
}

test("labels an unlabelled appearance so its flattened value stays visible", async () => {
  const document = await PDFDocument.load(await formWithUnlabelledAppearance());

  assert.equal(labelFieldAppearanceStreams(document), 1);
  document.getForm().flatten();

  assert.equal(formXObjectsOnFirstPage(document), 1);
});

test("without the label, the flattened value is not a Form XObject", async () => {
  const document = await PDFDocument.load(await formWithUnlabelledAppearance());

  document.getForm().flatten();

  assert.equal(formXObjectsOnFirstPage(document), 0);
});

test("leaves labelled appearances and PDFs without a form alone", async () => {
  const plain = await PDFDocument.create();
  plain.addPage();
  assert.equal(labelFieldAppearanceStreams(plain), 0);

  const document = await PDFDocument.create();
  const page = document.addPage();
  const field = document.getForm().createTextField("name");
  field.setText("Already fine");
  field.addToPage(page, { x: 10, y: 10, width: 100, height: 20 });
  document.getForm().updateFieldAppearances();

  assert.equal(labelFieldAppearanceStreams(document), 0);
});

test("gives an appearance with no bounding box the widget's size", async () => {
  const document = await PDFDocument.load(
    await formWithUnlabelledAppearance({ keepBBox: false }),
  );

  assert.equal(labelFieldAppearanceStreams(document), 1);

  const widget = document
    .getForm()
    .getTextField("customer")
    .acroField.getWidgets()[0];
  const { width, height } = widget.getRectangle();
  const bbox = widget.dict
    .lookup(PDFName.of("AP"), PDFDict)
    .lookup(PDFName.of("N"), PDFStream)
    .dict.lookup(PDFName.of("BBox"), PDFArray)
    .asArray()
    .map((value) => Number(value.toString()));

  assert.deepEqual(bbox, [0, 0, width, height]);
});

// Both signing paths flatten the source form; each must label it first.

test("revision zero keeps an unlabelled filled value drawable", async () => {
  const revisionZero = await PDFDocument.load(
    await prepareRevisionZero(
      await formWithUnlabelledAppearance({ keepBBox: false }),
    ),
  );

  assert.equal(formXObjectsOnFirstPage(revisionZero), 1);
});

test("the signed PDF keeps an unlabelled filled value drawable", async () => {
  const source = await formWithUnlabelledAppearance({ keepBBox: false });
  const now = 1_800_000_000;
  const envelope = {
    completedAt: now,
    id: "envelope-1",
    pageCount: 1,
    sourcePdfHash: sha256Hex(source),
    sourcePdfKey: "source.pdf",
    title: "Filled form",
  } as EnvelopeRecord;
  const storageService = {
    getObject: async () => ({
      body: source,
      contentLength: source.byteLength,
      contentType: "application/pdf",
    }),
  } as unknown as StorageService;
  const signed = await PDFDocument.load(
    await renderFinalizedEnvelopePdf(
      {
        auditEvents: [],
        completedAt: now,
        envelope,
        fields: [],
        pages: [],
        signers: [],
        sourcePdfKey: "source.pdf",
      },
      { seal: (document) => document.save(), storageService },
    ),
  );

  assert.equal(formXObjectsOnFirstPage(signed), 1);
});
