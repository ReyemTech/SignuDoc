import assert from "node:assert/strict";
import test from "node:test";

import { PDFDocument } from "pdf-lib";

import {
  collectCodePoints,
  embedTextFaces,
  toDrawableText,
} from "./pdf-fonts.ts";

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
      content.items.map((item: { str?: string }) => item.str ?? "").join(""),
    );
  }

  await document.destroy();

  return parts.join("\n");
}

test("toDrawableText keeps one line of visible characters", () => {
  assert.equal(toDrawableText("a\tb\nc\r\nd"), "a b c  d");
  assert.equal(toDrawableText("9:41 AM"), "9:41 AM");
  assert.equal(toDrawableText("zero​width﻿"), "zerowidth");
  // Decomposed "é" is drawn as the single composed character.
  assert.equal(toDrawableText("Café"), "Café");
  assert.equal(toDrawableText("\ud800"), "");
});

test("collectCodePoints walks every string in a value", () => {
  const codePoints = collectCodePoints([
    { name: "Ab", nested: { value: "c" } },
    null,
    7,
    ["山"],
  ]);

  assert.deepEqual(
    [...codePoints].sort((left, right) => left - right),
    [0x41, 0x62, 0x63, 0x5c71],
  );
});

test("text outside Windows-1252 is drawn and can be read back", async () => {
  const lines = [
    "Zażółć gęślą jaźń Łukasz",
    "Привет мир Ελληνικά Việt",
    "契約書 山田太郎 한국어 签名",
  ];
  const pdfDocument = await PDFDocument.create();
  const faces = await embedTextFaces(pdfDocument, lines, {
    bold: true,
    certificate: true,
    signature: true,
  });
  const page = pdfDocument.addPage([612, 400]);

  lines.forEach((line, index) => {
    faces.regular.drawText(page, line, {
      size: 12,
      x: 40,
      y: 340 - index * 30,
    });
    faces.bold.drawText(page, line, { size: 12, x: 40, y: 240 - index * 30 });
  });
  faces.signature.drawText(page, "Łukasz 山田", { size: 24, x: 40, y: 100 });

  const pdfBytes = await pdfDocument.save();
  const text = await extractText(pdfBytes);

  for (const line of lines) {
    assert.ok(text.includes(line), `missing: ${line}`);
  }

  assert.ok(text.includes("Łukasz 山田"));
  // Three subset fonts plus the whole script font: the 14 MB CJK font must
  // not have been embedded whole.
  assert.ok(
    pdfBytes.byteLength < 700_000,
    `PDF is ${String(pdfBytes.byteLength)} bytes`,
  );
});

test("Thai text is drawn with its marks placed and can be read back", async () => {
  const lines = ["สัญญาบริการ ที่ ปู่ ผู้ใหญ่", "Signed by สมชาย ใจดี"];
  const pdfDocument = await PDFDocument.create();
  const faces = await embedTextFaces(pdfDocument, [...lines, "น้ำ"], {
    bold: true,
    certificate: true,
    signature: true,
  });
  const page = pdfDocument.addPage([612, 300]);

  lines.forEach((line, index) => {
    faces.regular.drawText(page, line, {
      size: 14,
      x: 40,
      y: 240 - index * 30,
    });
    faces.bold.drawText(page, line, { size: 14, x: 40, y: 160 - index * 30 });
  });
  faces.signature.drawText(page, "สมชาย Smith", { size: 24, x: 40, y: 60 });
  // Sara am is split by the font into two glyphs, so reading it back from the
  // PDF gives an extra "า": it is checked for drawing, not for text.
  faces.regular.drawText(page, "น้ำ", { size: 14, x: 40, y: 30 });

  // The Thai run is split off from the Latin one and drawn mark by mark.
  const runs = faces.regular.runs(lines[1]!);

  assert.deepEqual(
    runs.map((run) => [run.text, run.positioned ?? false]),
    [
      ["Signed by ", false],
      ["สมชาย ใจดี", true],
    ],
  );

  const pdfBytes = await pdfDocument.save();
  const text = (await extractText(pdfBytes)).replace(/\s+/g, "");

  for (const line of lines) {
    assert.ok(text.includes(line.replace(/\s+/g, "")), `missing: ${line}`);
  }

  assert.ok(!text.includes("�"));
  // Thai text must not pull in the 14 MB CJK font.
  assert.ok(
    pdfBytes.byteLength < 1_000_000,
    `PDF is ${String(pdfBytes.byteLength)} bytes`,
  );
});

test("Thai marks are drawn where the font places them", async () => {
  const pdfDocument = await PDFDocument.create();
  const faces = await embedTextFaces(pdfDocument, ["ปู่"]);
  const page = pdfDocument.addPage([300, 100]);

  faces.regular.drawText(page, "ปู่", { size: 20, x: 10, y: 50 });

  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await pdfjs.getDocument({
    data: new Uint8Array(await pdfDocument.save()),
    useSystemFonts: false,
    verbosity: 0,
  }).promise;
  const content = await (await document.getPage(1)).getTextContent();
  const items = content.items as { str?: string; transform?: number[] }[];
  const x = (text: string) =>
    items.find((item) => item.str === text)?.transform?.[4];

  await document.destroy();

  // Drawn one after another, the zero-width tone mark would land exactly on
  // the vowel below the letter. The font moves it back over the letter.
  const vowel = x("\u0e39");
  const toneMark = x("\u0e48");

  assert.ok(vowel !== undefined && toneMark !== undefined);
  assert.ok(
    toneMark < vowel - 0.5,
    `tone mark at ${String(toneMark)}, vowel at ${String(vowel)}`,
  );
});

test("a mixed line is split into runs, one per font", async () => {
  const pdfDocument = await PDFDocument.create();
  const faces = await embedTextFaces(pdfDocument, [
    "Signed by 山田 太郎 today",
  ]);
  const runs = faces.regular.runs("Signed by 山田 太郎 today");

  assert.deepEqual(
    runs.map((run) => run.text),
    ["Signed by ", "山田 太郎 ", "today"],
  );
  assert.equal(runs[0]!.font, runs[2]!.font);
  assert.notEqual(runs[0]!.font, runs[1]!.font);
  assert.ok(faces.regular.widthOfTextAtSize("山田", 10) > 0);
});

test("a character no font has becomes U+FFFD instead of failing", async () => {
  const pdfDocument = await PDFDocument.create();
  const faces = await embedTextFaces(pdfDocument, ["مرحبا שלום 😀 ok"]);
  const page = pdfDocument.addPage([400, 100]);

  assert.doesNotThrow(() => {
    faces.regular.drawText(page, "مرحبا שלום 😀 ok", {
      size: 12,
      x: 10,
      y: 50,
    });
    // Text that was never announced to embedTextFaces is replaced too.
    faces.regular.drawText(page, "山", { size: 12, x: 10, y: 20 });
  });

  const text = await extractText(await pdfDocument.save());

  assert.match(text, /�+ �+ � ok/);
});

test("without a subsetter whole Latin fonts are embedded and CJK is left out", async () => {
  const pdfDocument = await PDFDocument.create();
  const faces = await embedTextFaces(pdfDocument, ["Łukasz 山田"], {
    subset: () => {
      throw new Error("no subsetter");
    },
  });
  const page = pdfDocument.addPage([400, 100]);

  faces.regular.drawText(page, "Łukasz 山田", { size: 12, x: 10, y: 50 });

  const text = await extractText(await pdfDocument.save());

  assert.ok(text.includes("Łukasz"));
  assert.ok(!text.includes("山田"));
});

async function readSignatureLines(
  pdfBytes: Uint8Array,
): Promise<{ str: string; width: number }[]> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const document = await pdfjs.getDocument({
    data: new Uint8Array(pdfBytes),
    useSystemFonts: false,
    verbosity: 0,
  }).promise;
  const content = await (await document.getPage(1)).getTextContent();
  const items = (content.items as { str?: string; width?: number }[])
    .filter((item) => item.str)
    .map((item) => ({ str: item.str!, width: item.width ?? 0 }));

  await document.destroy();

  return items;
}

test("typed signatures drawn with ligatures read back whole and keep their widths (issues #58, #59)", async () => {
  // Great Vibes draws "Pr", "or", "en" and "th" as one glyph each. Those
  // glyphs used to be missing from the font's ToUnicode map and /W widths.
  const names = [
    "Priya Patel",
    "Jordan Lee",
    "Riley Recipient",
    "John Smith",
    "Diego Ruiz",
  ];
  const size = 30;
  const pdfDocument = await PDFDocument.create();
  const faces = await embedTextFaces(pdfDocument, names, { signature: true });
  const page = pdfDocument.addPage([612, 500]);

  names.forEach((name, index) => {
    faces.signature.drawText(page, name, {
      size,
      x: 40,
      y: 440 - index * 80,
    });
  });

  const lines = await readSignatureLines(await pdfDocument.save());

  assert.deepEqual(
    lines.map((line) => line.str),
    names,
  );

  for (const [index, name] of names.entries()) {
    // The width a reader takes from the PDF is the width the name was laid
    // out with. A missing width defaults to 1000, which showed as a gap.
    assert.ok(
      Math.abs(
        lines[index]!.width - faces.signature.widthOfTextAtSize(name, size),
      ) < 0.5,
      `${name}: ${String(lines[index]!.width)} wide in the PDF, ${String(faces.signature.widthOfTextAtSize(name, size))} laid out`,
    );
  }
});
