import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import { PDFDocument } from "pdf-lib";

import {
  appendDocumentTimestamp,
  digestOfRanges,
  fillSignature,
  findSignatures,
  prepareSignedUpdate,
  readTrailer,
  signaturePlaceholder,
} from "./pdf-incremental.ts";

// The update helpers work on views of the file instead of copies of it
// (a PDF can be tens of megabytes, and a function's memory is limited). These
// check that what they hand out still means what it did.

async function makePdf(): Promise<Uint8Array> {
  const pdf = await PDFDocument.create();

  pdf.addPage([612, 792]);

  return pdf.save({ useObjectStreams: false });
}

async function prepare() {
  const bytes = await makePdf();
  const trailer = readTrailer(bytes);
  const prepared = prepareSignedUpdate(bytes, [
    {
      body: Buffer.from(
        `<<\n/Type /Sig\n${signaturePlaceholder(64)}\n>>`,
        "latin1",
      ),
      ref: { generation: 0, number: trailer.size },
    },
  ]);

  return { bytes, prepared };
}

test("a prepared update's signed ranges are the file without its signature slot", async () => {
  const { prepared } = await prepare();
  const [before, after] = prepared.signedRanges;
  const slot = Buffer.from(
    prepared.bytes.subarray(
      before.length,
      prepared.bytes.length - after.length,
    ),
  ).toString("latin1");

  assert.match(slot, /^<0+>$/);
  assert.equal(slot.length, 64 * 2 + 2);
  assert.deepEqual(
    digestOfRanges(prepared.signedRanges),
    createHash("sha256")
      .update(Buffer.concat([before, after]))
      .digest(),
  );
});

test("fillSignature leaves the prepared file as it was and returns a signed copy", async () => {
  const { prepared } = await prepare();
  const original = prepared.bytes.slice();
  const signature = Buffer.from([0x30, 0x03, 0x02, 0x01, 0x07]);
  const signed = fillSignature(prepared.bytes, signature);

  assert.deepEqual(prepared.bytes, original);
  assert.notEqual(signed, prepared.bytes);
  assert.equal(signed.length, prepared.bytes.length);

  const [found] = findSignatures(signed);

  assert.deepEqual(found?.contents, signature);
  // A filled slot cannot be filled again.
  assert.throws(() => fillSignature(signed, signature), /not empty/);
});

test("fillSignature leaves a Buffer passed in as it was too", async () => {
  const { prepared } = await prepare();
  // A Buffer is a Uint8Array whose slice() is a view, not a copy.
  const input = Buffer.from(prepared.bytes);
  const original = Buffer.from(input);
  const signature = Buffer.from([0x30, 0x03, 0x02, 0x01, 0x07]);
  const signed = fillSignature(input, signature);

  assert.deepEqual(input, original);
  assert.deepEqual(findSignatures(signed)[0]?.contents, signature);
});

test("a document timestamp is made over the file around its slot, and found again", async () => {
  const bytes = await makePdf();
  const token = Buffer.from([0x30, 0x03, 0x02, 0x01, 0x2a]);
  let digest: Buffer | null = null;
  const stamped = await appendDocumentTimestamp(
    bytes,
    async (given) => {
      digest = given;

      return token;
    },
    { contentsBytes: 128 },
  );
  const [found, ...rest] = findSignatures(stamped);

  assert.equal(rest.length, 0);
  assert.equal(found?.subFilter, "ETSI.RFC3161");
  assert.deepEqual(found.contents, token);

  const [, length, resume, restLength] = found.byteRange;

  assert.equal(resume + restLength, stamped.length);
  assert.deepEqual(
    digest,
    createHash("sha256")
      .update(stamped.subarray(0, length))
      .update(stamped.subarray(resume))
      .digest(),
  );
  // Everything before the update is untouched.
  assert.deepEqual(stamped.subarray(0, bytes.length), bytes);
});
