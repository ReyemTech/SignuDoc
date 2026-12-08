import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { stripTypeScriptTypes } from "node:module";
import { resolve } from "node:path";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { writeLargePdf, writeSamplePdf } from "./support/sample-pdf";
import { signInAsAdministrator } from "./support/admin-session";

test("the single-PDF upload form rejects multiple files and works without crypto.randomUUID", async ({
  page,
}, info) => {
  test.skip(
    process.env.MULTI_DOCUMENT_ENVELOPES_ENABLED === "true" ||
      process.env.E2E_STORAGE_DRIVER === "blob",
  );
  await signInAsAdministrator(page);
  await page.goto("/envelopes/new");
  await page.evaluate(() =>
    Object.defineProperty(crypto, "randomUUID", {
      value: undefined,
      configurable: true,
    }),
  );
  const file = await writeSamplePdf(info.outputPath("one.pdf"));
  const dt = await page.evaluateHandle(() => {
    const dt = new DataTransfer();
    for (const name of ["a.pdf", "b.pdf"])
      dt.items.add(new File(["%PDF"], name, { type: "application/pdf" }));
    return dt;
  });
  await page
    .getByLabel("Upload PDF")
    .dispatchEvent("drop", { dataTransfer: dt });
  await expect(
    page.getByText(
      "Choose one PDF. Multiple documents are disabled on this install.",
    ),
  ).toBeVisible();
  await page.getByLabel("Upload PDF").setInputFiles(file);
  await expect(page.getByRole("button", { name: "Next ->" })).toBeEnabled();
  await page.getByRole("button", { name: "Next ->" }).click();
  await expect(page).toHaveURL(/\/signers$/);
});

test("local storage prepares ordered packets using the browser, REST API keys and MCP prepare keys", async ({
  page,
  request,
}, info) => {
  test.skip(
    process.env.MULTI_DOCUMENT_ENVELOPES_ENABLED !== "true" ||
      (process.env.E2E_STORAGE_DRIVER ?? "local") !== "local",
  );
  await signInAsAdministrator(page);
  await page.goto("/envelopes/new");
  const files = await Promise.all(
    ["first", "second", "third"].map((name) =>
      writeLargePdf(info.outputPath(name + ".pdf"), 8 * 1024 * 1024),
    ),
  );
  await page.getByLabel("Upload PDF").setInputFiles(files);
  await page.getByRole("button", { name: "Move third.pdf up" }).click();
  const created = page.waitForResponse(
    (r) =>
      r.url().endsWith("/api/envelopes") && r.request().method() === "POST",
  );
  await page.getByRole("button", { name: "Next ->" }).click();
  const response = await created;
  const data = await response.json();
  expect(response.status(), JSON.stringify(data)).toBe(201);
  expect(data.documents.map((d: { filename: string }) => d.filename)).toEqual([
    "first.pdf",
    "third.pdf",
    "second.pdf",
  ]);
  await expect(page).toHaveURL(/\/signers$/);
  for (const doc of data.documents) {
    const preview = await page.request.get(doc.sourcePreviewUrl);
    expect(preview.status()).toBe(200);
    expect(preview.headers()["cache-control"]).toBe("private, no-store");
    expect(preview.headers()["x-content-type-options"]).toBe("nosniff");
    expect(preview.headers()["content-disposition"]).toMatch(/^inline;/);
    expect((await preview.body()).byteLength).toBe(doc.sizeBytes);
  }
  await page.goto("/settings");
  await page.getByPlaceholder("For example: Billing app").fill("Packet API");
  await page.getByRole("button", { name: "Create key" }).click();
  const key = await page
    .getByTestId("new-api-key")
    .locator("code")
    .textContent();
  const headers = {
    authorization: `Bearer ${key}`,
    "idempotency-key": "packet-preview",
  };
  const documents: { filename: string; uploadId: string }[] = [];
  for (const [index, file] of files.entries()) {
    const issue = await request.post("/api/v1/uploads", { headers });
    expect(issue.status(), await issue.text()).toBe(201);
    const target = await issue.json();
    expect(target.requiresApiKey).toBe(true);
    const bytes = await readFile(file);
    if (index === 0) {
      expect(
        (
          await request.put(target.url, {
            data: bytes,
            headers: target.headers,
          })
        ).status(),
      ).toBe(401);
      expect(
        (
          await request.put(target.url, {
            data: "text",
            headers: { ...headers, "content-type": "text/plain" },
          })
        ).status(),
      ).toBe(400);
      expect(
        (
          await request.put(target.url, {
            data: Buffer.from("broken PDF"),
            headers: { ...headers, ...target.headers },
          })
        ).status(),
      ).toBe(400);
      expect(
        (
          await request.put(target.url, {
            data: Buffer.alloc(target.maxBytes + 1),
            headers: { ...headers, ...target.headers },
          })
        ).status(),
      ).toBe(413);
    }
    const upload = await request.put(target.url, {
      data: bytes,
      headers: { ...headers, ...target.headers },
    });
    expect(upload.status(), await upload.text()).toBe(201);
    documents.push({
      filename: `rest-${index}.pdf`,
      uploadId: target.uploadId,
    });
  }
  const payload = {
    title: "REST packet",
    documents,
    signers: [{ ref: "a", name: "Ada", email: "ada@example.com" }],
    fields: documents.map((doc) => ({
      documentId: doc.uploadId,
      signer: "a",
      type: "signature",
      page: 1,
      x: 0,
      y: 0,
      width: 0.25,
      height: 0.1,
    })),
  };
  const result = await request.post("/api/v1/envelopes", {
    data: payload,
    headers,
  });
  expect(result.status(), await result.text()).toBe(201);
  const apiEnvelope = await result.json();
  expect(
    apiEnvelope.documents.map((doc: { filename: string }) => doc.filename),
  ).toEqual(documents.map((doc) => doc.filename));
  const replay = await request.post("/api/v1/envelopes", {
    data: payload,
    headers,
  });
  expect((await replay.json()).id).toBe(apiEnvelope.id);
  for (const [i, doc] of apiEnvelope.documents.entries()) {
    const preview = await request.get(doc.sourcePreviewUrl, { headers });
    expect(preview.status()).toBe(200);
    expect(preview.headers()["content-disposition"]).toMatch(/^inline;/);
    expect((await preview.body()).equals(await readFile(files[i]))).toBe(true);
  }
  await page
    .getByTestId("new-api-key")
    .getByRole("button", { name: "Done" })
    .click();
  await page.getByPlaceholder("For example: Billing app").fill("MCP prepare");
  await page.locator("select[name=api-key-scope]").selectOption("prepare");
  await page.getByRole("button", { name: "Create key" }).click();
  await expect(
    page.getByText("Copy the key for MCP prepare now.", { exact: false }),
  ).toBeVisible();
  const prepare = await page
    .getByTestId("new-api-key")
    .locator("code")
    .textContent();
  const restrictedPreview = await request.get(
    apiEnvelope.documents[0].sourcePreviewUrl,
    { headers: { authorization: "Bearer " + prepare } },
  );
  expect(restrictedPreview.status()).toBe(404);
  const client = new Client({ name: "Local upload smoke", version: "1.0.0" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/api/mcp", page.url()), {
        requestInit: { headers: { authorization: "Bearer " + prepare } },
      }),
    );
    const docs: { filename: string; uploadId: string }[] = [];
    for (const file of files.slice(0, 2)) {
      const issue = await client.callTool({
        name: "request_pdf_upload",
        arguments: {},
      });
      expect(issue.isError, JSON.stringify(issue.content)).toBeFalsy();
      const target = issue.structuredContent as {
        url: string;
        uploadId: string;
        requiresApiKey: boolean;
      };
      expect(target.requiresApiKey).toBe(true);
      const bytes = await readFile(file);
      expect(
        (
          await request.put(target.url, {
            data: bytes,
            headers: {
              authorization: "Bearer " + key,
              "content-type": "application/pdf",
            },
          })
        ).status(),
      ).toBe(403);
      const put = await request.put(target.url, {
        data: bytes,
        headers: {
          authorization: "Bearer " + prepare,
          "content-type": "application/pdf",
        },
      });
      expect(put.status(), await put.text()).toBe(201);
      docs.push({
        filename: "mcp-" + docs.length + ".pdf",
        uploadId: target.uploadId,
      });
    }
    const result = await client.callTool({
      name: "create_envelope_draft",
      arguments: {
        ...payload,
        title: "MCP packet",
        documents: docs,
        idempotencyKey: "mcp-packet-smoke",
        fields: docs.map((doc) => ({
          ...payload.fields[0],
          documentId: doc.uploadId,
        })),
      },
    });
    expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    expect(
      (result.structuredContent as { draft: { documents: unknown[] } }).draft
        .documents,
    ).toHaveLength(2);
  } finally {
    await client.close();
  }
});

test("a plain HTTP origin can submit single and multiple PDFs through Blob", async ({
  page,
}) => {
  const uploadModule = stripTypeScriptTypes(
    await readFile(resolve("src/lib/browser-draft-upload.ts"), "utf8"),
  );
  const keys: string[] = [];
  const submitted: unknown[] = [];
  await page.route("http://blob-upload.test/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/")
      return route.fulfill({
        contentType: "text/html",
        body: '<script type="importmap">{"imports":{"@vercel/blob/client":"/blob.js"}}</script>',
      });
    if (path === "/upload.js")
      return route.fulfill({
        contentType: "text/javascript",
        body: uploadModule,
      });
    if (path === "/blob.js")
      return route.fulfill({
        contentType: "text/javascript",
        body: 'export async function uploadPresigned(key,file){await fetch("/stored/"+key,{method:"PUT",body:file});}',
      });
    if (path.startsWith("/stored/")) {
      keys.push(path.slice("/stored/".length));
      expect(route.request().postData()).toBe("%PDF");
      return route.fulfill({ status: 201 });
    }
    if (path === "/api/envelopes") {
      submitted.push(route.request().postDataJSON());
      return route.fulfill({ status: 201 });
    }
    return route.abort();
  });
  await page.goto("http://blob-upload.test/");
  const platform = await page.evaluate(() => ({
    secure: isSecureContext,
    uuid: typeof crypto.randomUUID,
  }));
  expect(platform).toEqual({ secure: false, uuid: "undefined" });
  await page.evaluate(async () => {
    const path = "/upload.js";
    const { createDraftFromUploads } = await import(path);
    const files = ["a.pdf", "b.pdf"].map(
      (name) => new File(["%PDF"], name, { type: "application/pdf" }),
    );
    await createDraftFromUploads(files.slice(0, 1), "One", "uploads/owner/");
    await createDraftFromUploads(files, "Two", "uploads/owner/");
  });
  expect(new Set(keys).size).toBe(3);
  for (const key of keys)
    expect(key).toMatch(/^uploads\/owner\/[a-f0-9-]{36}\.pdf$/);
  expect(submitted).toEqual([
    { title: "One", filename: "a.pdf", uploadKey: keys[0] },
    {
      title: "Two",
      documents: [
        { filename: "a.pdf", uploadKey: keys[1] },
        { filename: "b.pdf", uploadKey: keys[2] },
      ],
    },
  ]);
});
