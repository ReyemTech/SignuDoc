import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { expect, test as base } from "@playwright/test";
import { hashPassword } from "better-auth/crypto";
import { PDFDocument } from "pdf-lib";
import pg from "pg";

import {
  drainRecovery,
  extractLink,
  extractLinks,
  waitForEmail,
} from "./support/outbox";
import { writeSamplePdf } from "./support/sample-pdf";
import { startSignInWindowAfresh } from "./support/sign-in-limit";
import {
  e2eAppUrl,
  e2eDataDir,
  e2eDatabaseUrl,
  e2eRecoveryEnabled,
} from "../playwright.config";

const test = base.extend<{ sender: { database: pg.Pool; userId: string } }>({
  sender: async ({ page }, runWithSender) => {
    const database = new pg.Pool({ connectionString: e2eDatabaseUrl });
    const userId = randomUUID();
    const email = userId + "@example.test";
    const password = randomUUID();
    try {
      // An independent verified sender lets this run on a fresh install and
      // leaves the first-run setup and its administrator to the signing suite.
      await database.query(
        'insert into public."user" (id, name, email, "emailVerified") values ($1, $2, $3, true)',
        [userId, "Packet Sender", email],
      );
      await database.query(
        'insert into account (id, "accountId", "providerId", "userId", password) values ($1, $2, $3, $2, $4)',
        [randomUUID(), userId, "credential", await hashPassword(password)],
      );
      await startSignInWindowAfresh(database);
      const login = await page.request.post("/api/auth/sign-in/email", {
        data: { email, password },
        headers: { origin: e2eAppUrl },
      });
      expect(login.status(), await login.text()).toBe(200);

      await runWithSender({ database, userId });
    } finally {
      await database.query('delete from public."user" where id=$1', [userId]);
      await database.end();
    }
  },
});

test("prepares three PDFs with document-local fields and preserves document order", async ({
  page,
  sender,
}, info) => {
  const { database, userId } = sender;
  const packetsEnabled =
    process.env.MULTI_DOCUMENT_ENVELOPES_ENABLED === "true";
  const files = await Promise.all(
    ["agreement.pdf", "schedule.pdf", "agreement.pdf"].map(
      async (name, index) => {
        const pdf = await PDFDocument.create();
        for (let n = 0; n <= index; n++)
          pdf
            .addPage(index === 2 ? [800, 400] : [400, 800])
            .drawText(name + " " + index);
        return {
          name,
          mimeType: "application/pdf",
          buffer: Buffer.from(await pdf.save()),
        };
      },
    ),
  );
  let envelopeId: string;
  let documentIds: string[];
  if (packetsEnabled) {
    await page.goto("/envelopes/new");
    await page.getByLabel("Envelope title").fill("Packet preparation");
    await page.getByLabel("Upload PDF").setInputFiles(files);
    const created = page.waitForResponse(
      (r) =>
        r.url().endsWith("/api/envelopes") && r.request().method() === "POST",
    );
    await page.getByRole("button", { name: "Next ->" }).click();
    const response = await created;
    const result = await response.json();
    expect(response.status(), JSON.stringify(result)).toBe(201);
    envelopeId = result.envelopeId;
    documentIds = result.documents.map((doc: { id: string }) => doc.id);
  } else {
    // Model a packet created before the operator rolled back the flag.
    // Only the fixture process enables creation. The app still runs with it off.
    const paths = await Promise.all(
      files.map(async (file, i) => {
        const dir = info.outputPath(String(i));
        await mkdir(dir, { recursive: true });
        const filePath = path.join(dir, file.name);
        await writeFile(filePath, file.buffer);
        return filePath;
      }),
    );
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [
        "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
        "e2e/support/create-existing-packet.ts",
        userId,
        ...paths,
      ],
      {
        env: {
          ...process.env,
          E2E_DATABASE_URL: e2eDatabaseUrl,
          DATABASE_URL: e2eDatabaseUrl,
          STORAGE_DRIVER: process.env.E2E_STORAGE_DRIVER ?? "local",
          STORAGE_LOCAL_DIR: path.join(e2eDataDir, "storage"),
          MULTI_DOCUMENT_ENVELOPES_ENABLED: "true",
          AUDIT_LOG: "off",
        },
      },
    );
    ({ envelopeId, documentIds } = JSON.parse(stdout));
    await page.goto(`/envelopes/${envelopeId}/signers`);
  }
  await page.getByLabel("Signer 1 name").fill("Riley Packet");
  await page.getByLabel("Signer 1 email").fill("riley@example.test");
  await page.getByRole("button", { name: "Next →" }).click();
  const selector = page.getByRole("combobox", { name: "Active document" });
  const options = [
    "1. agreement.pdf (1 page)",
    "2. schedule.pdf (2 pages)",
    "3. agreement.pdf (3 pages)",
  ];
  await expect(selector.locator("option")).toHaveText(options);
  await expect(selector).toHaveValue(documentIds[0]);
  // Self-hosted HTTP origins have crypto.getRandomValues but no randomUUID.
  await page.evaluate(() =>
    Object.defineProperty(crypto, "randomUUID", {
      value: undefined,
      configurable: true,
    }),
  );
  const signature = page.getByRole("button", {
    name: "Riley Packet · Sign",
    exact: true,
  });
  await page.getByRole("button", { name: "Signature", exact: true }).click();
  await page
    .getByLabel("Place Signature on page 1")
    .click({ position: { x: 40, y: 80 } });
  await expect(signature).toHaveCount(1);
  await page.getByRole("button", { name: "Copy field", exact: true }).click();
  await selector.selectOption(documentIds[1]);
  await expect(signature).toHaveCount(0);
  await page.getByRole("button", { name: "Next page", exact: true }).click();
  await expect(page.getByText("Page 2 of 2")).toBeVisible();
  const preview = page.waitForResponse(
    (response) =>
      new URL(response.url()).searchParams.get("documentId") === documentIds[2],
  );
  await selector.selectOption(documentIds[2]);
  expect((await preview).ok()).toBe(true);
  const landscape = page
    .getByRole("img", { name: "agreement.pdf, page 1" })
    .locator("canvas");
  await expect(landscape).toHaveCSS("opacity", "1");
  expect(
    await landscape.evaluate(
      (canvas) =>
        (canvas as HTMLCanvasElement).width /
        (canvas as HTMLCanvasElement).height,
    ),
  ).toBeCloseTo(2, 1);
  await expect(page.getByText("Page 1 of 3")).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Previous page" }),
  ).toBeDisabled();
  await page.getByRole("button", { name: "Paste", exact: true }).click();
  await expect(signature).toHaveCount(1);
  await page.getByRole("button", { name: "Repeat on all pages" }).click();
  await page.getByRole("button", { name: "Date", exact: true }).click();
  await page
    .getByLabel("Place Date on page 1")
    .click({ position: { x: 150, y: 50 } });
  await page.getByRole("button", { name: "Next →" }).click();
  await expect(page).toHaveURL(/\/review$/);
  await expect(selector.locator("option")).toHaveText(options);
  await selector.selectOption(documentIds[2]);
  await expect(page.getByRole("img", { name: /agreement.pdf/ })).toBeVisible();
  await expect(
    page.getByRole("img", { name: /agreement.pdf/ }).locator("canvas"),
  ).toHaveCSS("opacity", "1");
  const send = page.getByRole("button", { name: "Send envelope" });
  if (packetsEnabled) await expect(send).toBeEnabled();
  else {
    await expect(send).toBeDisabled();
    await expect(
      page.getByText(/multiple documents are disabled/i),
    ).toBeVisible();
  }
  const fields = await database.query(
    "select document_id, page, type from fields where envelope_id=$1 order by document_id, page, type",
    [envelopeId],
  );
  expect(
    fields.rows
      .filter((f) => f.document_id === documentIds[0])
      .map((f) => f.page),
  ).toEqual([1]);
  expect(fields.rows.filter((f) => f.document_id === documentIds[1])).toEqual(
    [],
  );
  expect(
    fields.rows
      .filter((f) => f.document_id === documentIds[2])
      .map((f) => [f.page, f.type]),
  ).toEqual([
    [1, "date"],
    [1, "signature"],
    [2, "signature"],
    [3, "signature"],
  ]);
  await page.goto(`/envelopes/${envelopeId}/prepare`);
  await expect(signature).toHaveCount(1);
  await selector.selectOption(documentIds[1]);
  await expect(signature).toHaveCount(0);
  await selector.selectOption(documentIds[2]);
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(signature).toHaveCount(1);
  await expect(page.locator("[data-field-viewport]")).toHaveCSS(
    "aspect-ratio",
    "800 / 400",
  );
});

test("a single PDF keeps its fields when an older pod answers autosave", async ({
  page,
  sender,
}, info) => {
  await page.goto("/envelopes/new");
  await page.getByLabel("Envelope title").fill("Single agreement");
  await page
    .getByLabel("Upload PDF")
    .setInputFiles(await writeSamplePdf(info.outputPath("one.pdf")));
  await page.getByRole("button", { name: "Next ->" }).click();
  await page.getByLabel("Signer 1 name").fill("Solo Signer");
  await page.getByLabel("Signer 1 email").fill("solo@example.test");
  await page.getByRole("button", { name: "Next →" }).click();
  await expect(
    page.getByRole("img", { name: "Rendered PDF page 1" }),
  ).toBeVisible();
  await expect(
    page.getByRole("combobox", { name: "Active document" }),
  ).toHaveCount(0);
  await page.route("**/api/envelopes/*/fields", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    for (const field of data.fields) delete field.documentId;
    await route.fulfill({ response, json: data });
  });
  await page.getByRole("button", { name: "Signature", exact: true }).click();
  const saved = page.waitForResponse(
    (r) => r.url().endsWith("/fields") && r.request().method() === "PUT",
  );
  await page
    .getByLabel("Place Signature on page 1")
    .click({ position: { x: 40, y: 80 } });
  expect((await saved).status()).toBe(200);
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Solo Signer · Sign", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Next →" }).click();
  await expect(
    page.getByRole("button", { name: "Send envelope" }),
  ).toBeEnabled();
  await expect(
    page.getByRole("combobox", { name: "Active document" }),
  ).toHaveCount(0);
  expect(
    (
      await sender.database.query(
        "select document_id = envelope_id as sole from fields where envelope_id in (select id from envelopes where user_id=$1)",
        [sender.userId],
      )
    ).rows,
  ).toEqual([{ sole: true }]);
});

test("sender, signers, and watchers receive and download all three signed outputs by filename", async ({
  page,
  sender,
}) => {
  const { stdout } = await promisify(execFile)(
    process.execPath,
    [
      "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
      "e2e/support/signer-packet-fixture.ts",
      sender.userId,
      "--radio-choices",
      "--delivery",
    ],
    {
      env: {
        ...process.env,
        DATABASE_URL: e2eDatabaseUrl,
        E2E_DATABASE_URL: e2eDatabaseUrl,
        APP_URL: e2eAppUrl,
        STORAGE_DRIVER: "local",
        STORAGE_LOCAL_DIR: path.join(e2eDataDir, "storage"),
        EMAIL_DRIVER: "capture",
        EMAIL_CAPTURE_DIR: path.join(e2eDataDir, "outbox"),
        MULTI_DOCUMENT_ENVELOPES_ENABLED: "true",
        AUDIT_LOG: "off",
      },
    },
  );
  const packet = JSON.parse(stdout.trim().split("\n").at(-1)!);
  await page.goto("/sign/" + packet.token);
  await page.getByRole("checkbox").first().check();
  await page.getByRole("button", { name: "Agree and continue" }).click();
  const selector = page.getByRole("combobox", { name: "Active document" });
  await expect(selector.locator("option")).toHaveCount(3);
  await selector.selectOption(packet.documentIds[2]);
  await expect(
    page.getByRole("link", { name: "Download PDF" }),
  ).toHaveAttribute("href", new RegExp(packet.documentIds[2]));
  await expect(page.locator("[data-signing-field-id]")).toHaveCount(0);
  for (const [index, documentId] of packet.documentIds.slice(0, 2).entries()) {
    await selector.selectOption(documentId);
    await page.getByRole("button", { name: "Signature", exact: true }).click();
    const apply = page.getByRole("button", { name: "Apply signature" });
    if (index === 0) await apply.click();
  }
  const finish = page.getByRole("button", { name: "Finish", exact: true });
  await expect(
    page.getByRole("button", {
      name: "Go to next required field. 2 remaining.",
    }),
  ).toBeEnabled();
  await selector.selectOption(packet.documentIds[0]);
  await page.getByRole("radio", { name: "Yes" }).click();
  await expect(finish).toBeDisabled();
  await page
    .getByRole("button", { name: "Go to next required field. 1 remaining." })
    .click();
  await expect(selector).toHaveValue(packet.documentIds[1]);
  await page.getByRole("radio", { name: "No" }).click();
  await expect(finish).toBeEnabled();
  await selector.selectOption(packet.documentIds[0]);
  await expect(page.getByRole("radio", { name: "Yes" })).toBeChecked();
  await page.getByRole("button", { name: "Finish", exact: true }).click();
  await page
    .getByRole("button", { name: "Finish signing", exact: true })
    .click();
  await expect(page).toHaveURL(/\/done\?/);
  const invitation = await waitForEmail({
    to: `reviewer-${sender.userId}@example.test`,
    template: "signing_invitation",
  });
  const reviewUrl = extractLink(invitation.text, "/sign/");
  await page.goto(reviewUrl);
  await selector.selectOption(packet.documentIds[1]);
  await expect(
    page.getByRole("button", { name: "Finish", exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole("button", { name: "Complete review", exact: true })
    .click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: "Complete review", exact: true })
    .click();
  await expect(page.getByText(/Your review has been recorded/)).toBeVisible();
  if (e2eRecoveryEnabled) await drainRecovery();
  const filenames = ["Agreement.pdf", "Schedule.pdf", "Agreement (2).pdf"];
  const hashes = (
    await sender.database.query(
      "select signed_pdf_sha256 from envelope_documents where envelope_id=$1 order by display_order",
      [packet.envelopeId],
    )
  ).rows.map((r) => r.signed_pdf_sha256);
  async function checkDownloads() {
    for (const [i, filename] of filenames.entries()) {
      const link = page.getByRole("link", { name: filename, exact: true });
      await expect(link).toBeVisible();
      const response = await page.request.get(
        (await link.getAttribute("href"))!,
      );
      expect(response.status()).toBe(200);
      expect(
        createHash("sha256")
          .update(await response.body())
          .digest("hex"),
      ).toBe(hashes[i]);
    }
  }
  await checkDownloads();
  await page.goto(`/envelopes/${packet.envelopeId}`);
  await checkDownloads();
  const collection = await page.request.get(
    `/api/envelopes/${packet.envelopeId}/download?type=signed`,
  );
  expect(collection.status()).toBe(200);
  expect((await collection.json()).documents).toEqual(
    filenames.map((filename, i) =>
      expect.objectContaining({
        id: packet.documentIds[i],
        filename,
        outputStatus: "available",
      }),
    ),
  );
  const signedCopies = await Promise.all(
    filenames.map(async (name) => {
      const url = await page
        .getByRole("link", { name, exact: true })
        .getAttribute("href");
      return (await page.request.get(url!)).body();
    }),
  );
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const verificationUrls: string[] = [];
  for (const [index, signedCopy] of signedCopies.entries()) {
    const file = await pdfjs.getDocument({
      data: new Uint8Array(signedCopy),
      verbosity: 0,
    }).promise;
    const annotations = await (
      await file.getPage(file.numPages)
    ).getAnnotations();
    const verificationUrl = annotations.find((item: { url?: string }) =>
      item.url?.includes("/verify/envelope/"),
    )?.url;
    expect(verificationUrl).toBeTruthy();
    verificationUrls.push(verificationUrl!);
    const url = new URL(verificationUrl!);
    expect(url.searchParams.get("envelopeId")).toBe(packet.envelopeId);
    expect(url.searchParams.get("documentId")).toBe(packet.documentIds[index]);
    const verificationApi = new URL(url);
    verificationApi.pathname = "/api" + verificationApi.pathname;
    const verification = await page.request.get(verificationApi.toString());
    expect(verification.status()).toBe(200);
    expect((await verification.json()).signedPdfSha256).toBe(hashes[index]);
    const lastPage = await file.getPage(file.numPages);
    const text = await lastPage.getTextContent();
    expect(
      text.items.map((item: { str?: string }) => item.str ?? "").join(" "),
    ).not.toContain(hashes[index]);
    await file.destroy();
  }
  const wrongDocument = new URL(verificationUrls[1]);
  wrongDocument.pathname = "/api" + wrongDocument.pathname;
  wrongDocument.searchParams.set("documentId", packet.documentIds[0]);
  expect((await page.request.get(wrongDocument.toString())).status()).toBe(404);
  const verificationUrl = verificationUrls[1];
  await page.goto(verificationUrl);
  await expect(page.getByText(hashes[1], { exact: true })).toBeVisible();
  for (const index of [0, 1]) {
    await page.getByLabel("PDF to verify").setInputFiles({
      name: filenames[index],
      mimeType: "application/pdf",
      buffer: signedCopies[index],
    });
    await expect(
      page.getByText(
        index === 1
          ? "Your PDF matches this document."
          : "Your PDF does not match this document.",
        { exact: true },
      ),
    ).toBeVisible();
  }
  for (const to of [
    "signer@example.test",
    `reviewer-${sender.userId}@example.test`,
    `watcher-${sender.userId}@example.test`,
  ]) {
    const mail = await waitForEmail({
      to,
      template: "completion_notification",
    });
    for (const [i, filename] of filenames.entries()) {
      expect(mail.attachments).toContainEqual(
        expect.objectContaining({ filename, sha256: hashes[i] }),
      );
      const url = extractLinks(mail.text).find(
        (link) =>
          new URL(link).searchParams.get("documentId") ===
          packet.documentIds[i],
      );
      expect(url).toBeTruthy();
      const response = await page.request.get(url!);
      expect(
        createHash("sha256")
          .update(await response.body())
          .digest("hex"),
      ).toBe(hashes[i]);
    }
  }
  await page.goto(reviewUrl);
  await expect(
    page.getByRole("heading", {
      name: "The envelope is complete",
      exact: true,
    }),
  ).toBeVisible();
});
