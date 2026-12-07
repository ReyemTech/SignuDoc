import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { pdflibAddPlaceholder } from "@signpdf/placeholder-pdf-lib";
import {
  findByteRange,
  removeTrailingNewLine,
  SUBFILTER_ETSI_CADES_DETACHED,
} from "@signpdf/utils";
import forge from "node-forge";
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFSignature,
  StandardFonts,
} from "pdf-lib";

import type { EnvelopeRecord } from "../schemas/envelope.ts";
import type { FieldRecord } from "../schemas/field.ts";
import type { SignerRecord } from "../schemas/signer.ts";
import { renderFinalizedEnvelopePdf } from "./pdf-finalize.ts";
import { carriesSignature } from "./pdf-signed-source.ts";
import { findSignatures, type PdfSignature } from "./pdf-incremental.ts";
import { appendRevision, prepareRevisionZero } from "./pdf-revision.ts";
import {
  buildCadesSignature,
  createSelfSignedSealIdentity,
  fillSealSignature,
  saveSealedPdf,
  sha256Hex,
  SEAL_TEST_OIDS,
  type SealIdentity,
} from "./pdf-seal.ts";
import type { StorageService } from "./storage.ts";

// A document the other side signed digitally before it was uploaded (a
// bank, their e-signing service) holds that signature only for as long as
// the bytes it covers are never rewritten, and a reader finds it only
// while its field is in the form. Finishing an envelope made from such a
// document must add the stamps and the seal after those bytes, and leave
// the other side's signature field where it is.

const run = promisify(execFile);

function makeIdentity(commonName: string): SealIdentity {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });

  return createSelfSignedSealIdentity({
    commonName,
    organization: "Test",
    privateKeyPem: privateKey,
    publicKeyPem: publicKey,
  });
}

const otherSide = makeIdentity("The other side");
const install = makeIdentity("This install");

/** A one-page agreement with a filled-in form field, not yet signed. */
async function makeAgreement(): Promise<PDFDocument> {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([612, 792]);

  page.drawText("Master services agreement", {
    font: await pdf.embedFont(StandardFonts.Helvetica),
    x: 72,
    y: 700,
  });

  const company = pdf.getForm().createTextField("company");

  company.setText("Harbour & Finch");
  company.addToPage(page, { height: 20, width: 200, x: 72, y: 640 });

  return pdf;
}

/** The agreement signed by the other side, ending in a classic xref table. */
async function makeSignedSource(): Promise<Uint8Array> {
  return saveSealedPdf(await makeAgreement(), otherSide, {
    name: "The other side",
    reason: "Signed by the other side",
  });
}

/**
 * The agreement signed the way most programs save a signed file: with
 * object streams, so that it ends in a cross-reference stream.
 */
async function makeStreamSignedSource({
  indirectFields = false,
}: { indirectFields?: boolean } = {}): Promise<Uint8Array> {
  const pdf = await makeAgreement();

  pdflibAddPlaceholder({
    appName: "Other side",
    contactInfo: "",
    location: "",
    name: "The other side",
    pdfDoc: pdf,
    reason: "Signed by the other side",
    signatureLength: 8192,
    signingTime: new Date(),
    subFilter: SUBFILTER_ETSI_CADES_DETACHED,
  });

  if (indirectFields) {
    // Some writers keep the form's field list as an object of its own.
    const acroForm = pdf.catalog.lookup(PDFName.of("AcroForm"), PDFDict);

    acroForm.set(
      PDFName.of("Fields"),
      pdf.context.register(acroForm.lookup(PDFName.of("Fields"), PDFArray)),
    );
  }

  const pdfBytes = removeTrailingNewLine(
    Buffer.from(await pdf.save({ useObjectStreams: true })),
  );
  const { byteRangePlaceholder, byteRangePlaceholderPosition } =
    findByteRange(pdfBytes);
  const contentsAt = pdfBytes.indexOf(
    "/Contents ",
    byteRangePlaceholderPosition! + byteRangePlaceholder!.length,
  );
  const open = pdfBytes.indexOf("<", contentsAt);
  const close = pdfBytes.indexOf(">", open);

  pdfBytes.write(
    `/ByteRange [${[0, open, close + 1, pdfBytes.length - close - 1].join(" ")}]`.padEnd(
      byteRangePlaceholder!.length,
      " ",
    ),
    byteRangePlaceholderPosition!,
    "latin1",
  );

  const bytes = new Uint8Array(
    pdfBytes.buffer,
    pdfBytes.byteOffset,
    pdfBytes.byteLength,
  );
  const signedRanges = [
    bytes.subarray(0, open),
    bytes.subarray(close + 1),
  ] as const;

  return fillSealSignature(
    { bytes, signedRanges, slot: { close, open } },
    await buildCadesSignature(signedRanges, otherSide, { timestampUrl: null }),
  );
}

async function makeUnsignedSource(): Promise<Uint8Array> {
  return (await makeAgreement()).save();
}

/** Finishes an envelope made from `source`, sealing with the install's key. */
async function finish(source: Uint8Array): Promise<Uint8Array> {
  const now = 1_800_000_000;
  const envelope: EnvelopeRecord = {
    completedAt: now,
    createdAt: now - 500,
    declinedAt: null,
    evidenceKey: null,
    id: "envelope-1",
    pageCount: 1,
    sentAt: now - 400,
    signedPdfKey: null,
    sourcePdfFilename: "agreement.pdf",
    sourcePdfHash: sha256Hex(source),
    sourcePdfKey: "source.pdf",
    sourcePdfSizeBytes: source.byteLength,
    status: "completed",
    title: "Master services agreement",
    updatedAt: now,
    userId: "user-1",
    voidedAt: null,
  };
  const signers: SignerRecord[] = [
    {
      createdAt: now - 500,
      email: "ada@example.com",
      id: "signer-1",
      name: "Ada Example",
      signedAt: now,
      signOrder: 1,
      status: "signed",
      updatedAt: now,
    },
  ];
  const fields: FieldRecord[] = [
    {
      createdAt: now - 500,
      envelopeId: envelope.id,
      height: 0.05,
      id: "field-1",
      inputMethod: "typed",
      page: 1,
      required: true,
      signerId: "signer-1",
      submittedAt: now,
      type: "signature",
      updatedAt: now,
      value: "Ada Example",
      width: 0.4,
      x: 0.1,
      y: 0.3,
    },
  ];
  const storageService = {
    getObject: async () => ({
      body: source,
      contentLength: source.byteLength,
      contentType: "application/pdf",
    }),
  } as unknown as StorageService;

  return renderFinalizedEnvelopePdf(
    {
      auditEvents: [],
      completedAt: now,
      envelope,
      fields,
      pages: [],
      signers,
      sourcePdfKey: envelope.sourcePdfKey,
    },
    {
      seal: (pdfDocument) =>
        saveSealedPdf(pdfDocument, install, {
          name: "SignuDoc",
          reason: "Signed with SignuDoc",
        }),
      storageService,
    },
  );
}

/**
 * Whether the CMS in `signature` still matches the bytes its byte range
 * names in `file`, checked the way a reader does, without poppler.
 */
function signatureHolds(file: Uint8Array, signature: PdfSignature): boolean {
  const [a, b, c, d] = signature.byteRange;

  if (c + d > file.length) {
    return false;
  }

  const signedContent = Buffer.concat([
    Buffer.from(file.subarray(a, a + b)),
    Buffer.from(file.subarray(c, c + d)),
  ]);
  const message = forge.pkcs7.messageFromAsn1(
    forge.asn1.fromDer(signature.contents.toString("binary")),
  ) as unknown as {
    rawCapture: { authenticatedAttributes: forge.asn1.Asn1[] };
  };
  const digestAttribute = message.rawCapture.authenticatedAttributes.find(
    (attribute) =>
      forge.asn1.derToOid(
        (attribute.value as forge.asn1.Asn1[])[0]!.value as string,
      ) === SEAL_TEST_OIDS.messageDigest,
  );
  const digest = (
    (digestAttribute!.value as forge.asn1.Asn1[])[1]!.value as forge.asn1.Asn1[]
  )[0]!.value as string;

  return (
    Buffer.from(digest, "binary").toString("hex") ===
    forge.md.sha256
      .create()
      .update(signedContent.toString("binary"))
      .digest()
      .toHex()
  );
}

async function pdfsig(bytes: Uint8Array): Promise<string | null> {
  try {
    await run("pdfsig", ["-v"]);
  } catch {
    return null;
  }

  const directory = await mkdtemp(path.join(os.tmpdir(), "signed-source-"));

  try {
    const file = path.join(directory, "finished.pdf");

    await writeFile(file, bytes);

    // pdfsig exits with an error for a signature it cannot check.
    const { stdout } = await run("pdfsig", ["-nocert", file]).catch(
      (error: { stdout?: string }) => ({ stdout: error.stdout ?? "" }),
    );

    return stdout;
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

async function extractText(pdfBytes: Uint8Array): Promise<string> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    useSystemFonts: false,
    verbosity: 0,
  }).promise;
  const parts: string[] = [];

  for (let pageNumber = 1; pageNumber <= document.numPages; pageNumber += 1) {
    const page = await document.getPage(pageNumber);
    const content = await page.getTextContent();

    parts.push(
      content.items.map((item: { str?: string }) => item.str ?? "").join(" "),
    );
  }

  await document.destroy();

  return parts.join("\n");
}

// The same claims for a source that ends in a classic cross-reference table
// and for one that ends in a cross-reference stream.
for (const [kind, makeSource] of [
  ["classic cross-reference table", makeSignedSource],
  ["cross-reference stream", makeStreamSignedSource],
] as const) {
  const source = makeSource();

  test(`the bytes the other side signed are the first bytes of the finished file (${kind})`, async () => {
    const original = await source;

    if (kind === "cross-reference stream") {
      assert.ok(
        Buffer.from(original).includes("/Type /XRef"),
        "the fixture ends in a cross-reference stream",
      );
    }

    const finished = await finish(original);

    assert.ok(
      Buffer.from(finished.subarray(0, original.length)).equals(
        Buffer.from(original),
      ),
      "the source's own bytes were rewritten",
    );
  });

  test(`the other side's signature still matches what it covers (${kind})`, async () => {
    const original = await source;
    const finished = await finish(original);
    const signatures = findSignatures(finished);

    assert.equal(
      signatures.length,
      2,
      `signatures found: ${String(signatures.length)}, want theirs and the install's seal`,
    );
    assert.ok(signatureHolds(finished, signatures[0]!), "theirs does not hold");
    assert.ok(
      signatureHolds(finished, signatures[1]!),
      "the seal does not hold",
    );
    // Theirs covers exactly what they signed; the seal covers all of it.
    assert.equal(
      signatures[0]!.byteRange[2] + signatures[0]!.byteRange[3],
      original.length,
    );
    assert.equal(
      signatures[1]!.byteRange[2] + signatures[1]!.byteRange[3],
      finished.length,
    );
  });

  test(`a PDF reader finds both signatures valid (${kind})`, async (t) => {
    const report = await pdfsig(await finish(await source));

    if (report === null) {
      t.diagnostic("pdfsig is not installed; skipped the poppler check");
      return;
    }

    assert.equal(
      report.match(/Signature Validation: Signature is Valid\./g)?.length,
      2,
      report,
    );
  });

  test(`the stamps are in the finished file and the source still reads (${kind})`, async () => {
    const text = (await extractText(await finish(await source))).replace(
      /\s+/g,
      " ",
    );

    assert.ok(text.includes("Master services agreement"));
    assert.ok(text.includes("Ada Example"), "the signer's stamp is missing");
  });

  test(`the other side's signature field stays in the form (${kind})`, async () => {
    const finished = await finish(await source);
    const fields = (await PDFDocument.load(finished)).getForm().getFields();

    // The seal's field has a name of its own: two fields may not share one.
    assert.deepEqual(
      fields
        .filter((field) => field instanceof PDFSignature)
        .map((field) => field.getName())
        .sort(),
      ["Signature1", "Signature2"],
    );
    // The form they filled in is not flattened away either.
    assert.equal(
      (await PDFDocument.load(finished))
        .getForm()
        .getTextField("company")
        .getText(),
      "Harbour & Finch",
    );
  });
}

test("a document nobody signed is flattened and sealed as before", async () => {
  const finished = await finish(await makeUnsignedSource());
  const fields = (await PDFDocument.load(finished)).getForm().getFields();

  assert.deepEqual(
    fields.map((field) => field.getName()),
    ["Signature1"],
    "only the seal is left in the form, under the name it always had",
  );
});

test("revision zero of a signed source is the source itself", async () => {
  const source = await makeSignedSource();

  assert.ok(
    Buffer.from(await prepareRevisionZero(source)).equals(Buffer.from(source)),
  );
});

test("a signed source whose end cannot be read is still finished", async (t) => {
  const source = Buffer.from(await makeSignedSource());
  // Point the last startxref at the start of the file, where no
  // cross-reference section is. pdf-lib does not read the offset.
  const at = source.lastIndexOf("startxref");

  source.write(
    "startxref\n0\n%%EOF".padEnd(source.length - at, " "),
    at,
    "latin1",
  );

  const warn = t.mock.method(console, "warn", () => undefined);
  const finished = await finish(source);

  assert.equal(warn.mock.callCount(), 1);
  assert.match(String(warn.mock.calls[0]!.arguments[0]), /will not stay valid/);
  // The seal is the file's last signature, and it holds.
  assert.ok(signatureHolds(finished, findSignatures(finished).at(-1)!));
});

/** The object numbers a file's last update adds after `before` bytes. */
function objectsAddedAfter(file: Uint8Array, before: number): number[] {
  const text = Buffer.from(file.subarray(before)).toString("latin1");

  return [...text.matchAll(/(?:^|\n)(\d+) 0 obj\b/g)].map((match) =>
    Number(match[1]),
  );
}

/** The /Size of the file's last trailer or cross-reference stream. */
function sizeOf(file: Uint8Array): number {
  const tail = Buffer.from(file).toString("latin1");

  return Number([...tail.matchAll(/\/Size\s+(\d+)/g)].at(-1)![1]);
}

test("the update never reuses an object number the signed source already has", async () => {
  // pdf-lib does not count cross-reference streams and object streams as
  // objects. A new object that took one of their numbers is refused by
  // strict readers (pyHanko: "XRef stream objects must not be clobbered").
  const source = await makeStreamSignedSource();
  const size = sizeOf(source);
  const added = objectsAddedAfter(await finish(source), source.length);
  const reused = added.filter((number) => number < size);

  // Objects that already existed may be replaced; none may be a number the
  // source used for something pdf-lib did not load.
  const loaded = new Set(
    (await PDFDocument.load(source)).context
      .enumerateIndirectObjects()
      .map(([ref]) => ref.objectNumber),
  );

  assert.deepEqual(
    reused.filter((number) => !loaded.has(number)),
    [],
    `added ${added.join(", ")} to a source of /Size ${String(size)}`,
  );
});

test("a signer's revision never reuses an object number the signed source already has", async () => {
  const source = await makeStreamSignedSource();
  const loaded = new Set(
    (await PDFDocument.load(source)).context
      .enumerateIndirectObjects()
      .map(([ref]) => ref.objectNumber),
  );
  const { bytes } = await appendRevision(await prepareRevisionZero(source), {
    signature: {
      fieldName: "Signature 1 - Ada Example",
      signingTime: new Date(),
    },
  });
  const size = sizeOf(source);

  assert.deepEqual(
    objectsAddedAfter(bytes, source.length).filter(
      (number) => number < size && !loaded.has(number),
    ),
    [],
  );
});

test("a signer's field takes a free name when the source already has one by that name", async () => {
  const source = await makeSignedSource();
  const first = await appendRevision(await prepareRevisionZero(source), {
    signature: { fieldName: "Signature1", signingTime: new Date() },
  });
  const names = (await PDFDocument.load(first.bytes))
    .getForm()
    .getFields()
    .filter((field) => field instanceof PDFSignature)
    .map((field) => field.getName());

  assert.deepEqual(names.sort(), ["Signature1", "Signature1 (2)"]);
});

test("a signed source whose signature bytes are damaged is still finished", async () => {
  // A /Contents slot whose DER length cannot be read (0x30 0xff) must not
  // stop the envelope from finishing.
  const source = Buffer.from(await makeSignedSource());
  const signature = findSignatures(source)[0]!;
  const slot = signature.byteRange[1] + 1;

  source.write("30ff", slot, "latin1");

  const finished = await finish(source);

  assert.ok(signatureHolds(finished, findSignatures(finished).at(-1)!));
});

test("the other side's signature field stays when the form keeps its field list as an object of its own", async () => {
  const source = await makeStreamSignedSource({ indirectFields: true });
  const finished = await finish(source);

  assert.deepEqual(
    (await PDFDocument.load(finished))
      .getForm()
      .getFields()
      .filter((field) => field instanceof PDFSignature)
      .map((field) => field.getName())
      .sort(),
    ["Signature1", "Signature2"],
  );
  assert.equal(
    (await pdfsig(finished))?.match(/Signature is Valid\./g)?.length ?? 2,
    2,
  );
});

test("a file full of byte ranges that are not signatures is not taken for a signed one", () => {
  const filler = Buffer.from("/ByteRange [0 1 2 3] ".repeat(50_000), "latin1");

  assert.equal(carriesSignature(filler), false);
});

test("a damaged signature does not cost the seal its long-term validation data", async () => {
  const { collectValidationData } = await import("./pdf-ltv.ts");
  const data = await collectValidationData([Buffer.from("30ff00", "hex")], {
    fetch: async () => {
      throw new Error("no lookups expected");
    },
  });

  assert.deepEqual(data.problems, [
    "A signature in the file could not be read.",
  ]);
});
