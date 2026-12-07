import assert from "node:assert/strict";
import { test } from "node:test";

import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";

import type { ApiContext } from "../api/route.ts";
import type { ApiEnvelope } from "../api/envelopes.ts";
import { PDFDocument } from "pdf-lib";
import {
  importPdfDocument,
  DocumentImportError,
} from "../services/document-import.ts";
import { claimAndReadPendingUpload } from "../services/pending-uploads.ts";
import {
  createDraftToolHandlers,
  decodeInlinePdf,
  MAX_INLINE_PDF_BYTES,
  registerDraftTools,
} from "./draft-tools.ts";

const context: ApiContext = {
  actor: {
    apiKeyId: "prepare-key-1",
    email: "owner@example.test",
    ipAddress: null,
    name: "Owner",
    scope: "prepare",
    userAgent: null,
    userId: "user-1",
  },
  apiKey: { id: "prepare-key-1", name: "Owner", scope: "prepare" },
  rateLimit: { limit: 600, remaining: 599, resetSeconds: 60 },
  request: new Request("https://sign.example.test/api/mcp"),
};

function draftInput(overrides: Record<string, unknown> = {}) {
  return {
    copyRecipients: [{ email: "copy@example.test", name: "Copy" }],
    fields: [
      {
        height: 0.05,
        page: 1,
        signer: "client",
        type: "signature",
        width: 0.3,
        x: 0.1,
        y: 0.8,
      },
    ],
    filename: "agreement.pdf",
    idempotencyKey: "agent-request-123",
    pdfBase64: Buffer.from("%PDF-1.4\nfixture").toString("base64"),
    signers: [{ email: "signer@example.test", name: "Signer", ref: "client" }],
    title: "Service agreement",
    ...overrides,
  };
}

function fixtureEnvelope(): ApiEnvelope {
  return {
    completedAt: null,
    copyRecipients: [
      { email: "copy@example.test", id: "copy-1", name: "Copy" },
    ],
    documents: [],
    createdAt: "2026-11-23T00:00:00.000Z",
    declinedAt: null,
    delivery: "email",
    expired: false,
    expiresAt: null,
    files: { certificate: null, signed: null },
    id: "envelope-1",
    metadata: null,
    object: "envelope",
    pageCount: 1,
    sentAt: null,
    signatureLevel: "simple",
    signers: [
      {
        declinedAt: null,
        declineReason: null,
        email: "signer@example.test",
        id: "signer-1",
        name: "Signer",
        order: 1,
        ref: "client",
        role: "signer",
        signedAt: null,
        status: "pending",
        step: 1,
        viewedAt: null,
      },
    ],
    status: "draft",
    title: "Service agreement",
    voidedAt: null,
  };
}

function fakeDependencies(overrides: Record<string, unknown> = {}) {
  const envelope = fixtureEnvelope();
  const pending = new Map<string, Uint8Array>();
  const claimed = new Map<string, string>();
  const created: unknown[] = [];
  const completed = new Map<string, { body: unknown; status: number }>();

  return {
    applyUploadLimit: async () => null,
    completed,
    createEnvelopeForApi: async (
      _actor: unknown,
      input: unknown,
      sourcePdf: unknown,
      _database: unknown,
      options?: { onCreated?: (id: string) => Promise<void> },
    ) => {
      for (const doc of Array.isArray(sourcePdf) ? sourcePdf : [sourcePdf]) {
        if (typeof doc.body === "function") await doc.body();
      }
      created.push({ input, sourcePdf });
      await options?.onCreated?.(envelope.id);
      return envelope;
    },
    created,
    createStorageService: () => ({
      claimObject: async (key: string, generation = "1") => {
        if (claimed.has(key)) return false;
        claimed.set(key, generation);
        return true;
      },
      releaseClaim: async (key: string, generation: string) => {
        if (claimed.get(key) === generation) claimed.delete(key);
      },
      deleteObject: async (key: string) => {
        pending.delete(key);
      },
      getObject: async () => ({
        bucketName: "test",
        body: new Uint8Array(),
        key: "test",
      }),
      getObjectStream: async () => ({
        bucketName: "test",
        key: "test",
        stream: new ReadableStream(),
      }),
      headObject: async () => ({
        bucketName: "test",
        exists: false,
        key: "test",
      }),
      putObject: async () => ({ bucketName: "test", key: "test" }),
    }),
    discardPendingUpload: async ({ key }: { key: string }) => {
      pending.delete(
        key
          .split("/")
          .at(-1)!
          .replace(/\.pdf$/, ""),
      );
    },
    getDatabase: () =>
      ({}) as ReturnType<typeof import("../db/connection.ts").getDb>,
    getApiEnvelope: async () => envelope,
    issueApiUpload: async () => ({
      expiresAt: "2026-11-23T00:10:00.000Z",
      headers: { "content-type": "application/pdf" },
      maxBytes: 20 * 1024 * 1024,
      method: "PUT" as const,
      uploadId: "upload-1",
      url: "https://blob.example.test/upload-once",
    }),
    pending,
    readPendingUpload: async ({ key }: { key: string }) => {
      const uploadId = key
        .split("/")
        .at(-1)!
        .replace(/\.pdf$/, "");
      const bytes = pending.get(uploadId);

      if (!bytes) {
        throw new Error("missing upload");
      }

      return bytes;
    },
    resolveAppUrl: () => "https://sign.example.test",
    runIdempotently: async (
      idempotentContext: ApiContext,
      _route: string,
      body: string,
      run: (remember: (id: string) => Promise<void>) => Promise<{
        body: unknown;
        status: number;
      }>,
    ) => {
      const key = `${idempotentContext.actor.apiKeyId}:${idempotentContext.request.headers.get("idempotency-key")}`;
      const previous = completed.get(key);

      if (previous) {
        return Response.json(previous.body, { status: previous.status });
      }

      let resourceId: string | null = null;
      const result = await run(async (id) => {
        resourceId = id;
      });

      if (resourceId) {
        completed.set(key, result);
      }

      return Response.json(result.body, { status: result.status });
    },
    supportsMcpDirectUploads: () => true,
    ...overrides,
  };
}

test("inline PDFs are strictly decoded and capped at 3 MiB", () => {
  const small = Buffer.from("%PDF-1.4\nfixture").toString("base64");

  assert.equal(decodeInlinePdf(small).byteLength, 16);
  assert.throws(() => decodeInlinePdf("not base64!"), /base64/i);
  assert.throws(
    () =>
      decodeInlinePdf(
        Buffer.alloc(MAX_INLINE_PDF_BYTES + 1, 1).toString("base64"),
      ),
    /3 MiB/i,
  );
});

test("upload target tool returns the current API upload contract", async () => {
  const handlers = createDraftToolHandlers(context, fakeDependencies());
  const result = await handlers.requestPdfUpload();

  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent?.uploadId, "upload-1");
  assert.equal(result.structuredContent?.method, "PUT");
});

test("local storage refuses direct upload targets with a clear error", async () => {
  const handlers = createDraftToolHandlers(
    context,
    fakeDependencies({ supportsMcpDirectUploads: () => false }),
  );
  const result = await handlers.requestPdfUpload();

  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? "", /direct upload.*supported/i);
});

test("S3 upload target describes the returned multipart POST contract", async () => {
  const handlers = createDraftToolHandlers(
    context,
    fakeDependencies({
      issueApiUpload: async () => ({
        expiresAt: "2026-11-23T00:10:00.000Z",
        fields: { key: "uploads/user-1/upload.pdf" },
        maxBytes: 20 * 1024 * 1024,
        method: "POST" as const,
        uploadId: "upload-1",
        url: "https://s3.example.test/documents",
      }),
    }),
  );
  const result = await handlers.requestPdfUpload();

  assert.equal(result.structuredContent?.method, "POST");
  assert.deepEqual(result.structuredContent?.fields, {
    key: "uploads/user-1/upload.pdf",
  });
  assert.match(result.content[0]?.text ?? "", /multipart POST/i);
  assert.match(result.content[0]?.text ?? "", /file field named file/i);
});

test("draft creation refuses send, missing files, and invalid signer field references", async () => {
  const handlers = createDraftToolHandlers(context, fakeDependencies());

  const send = await handlers.createEnvelopeDraft(
    draftInput({ send: { permittedUseConfirmed: true } }),
  );
  const missingFile = await handlers.createEnvelopeDraft(
    draftInput({
      uploadId: "00000000-0000-4000-8000-000000000001",
      pdfBase64: undefined,
    }),
  );
  const invalidRef = await handlers.createEnvelopeDraft(
    draftInput({ fields: [{ ...draftInput().fields[0], signer: "unknown" }] }),
  );

  assert.equal(send.isError, true);
  assert.equal(missingFile.isError, true);
  assert.equal(invalidRef.isError, true);
});

test("same idempotency key replays the draft and a pending upload cannot be reused", async () => {
  const dependencies = fakeDependencies({
    issueApiUpload: async () => ({
      expiresAt: "2026-11-23T00:10:00.000Z",
      fields: { key: "uploads/user-1/upload.pdf" },
      maxBytes: 20 * 1024 * 1024,
      method: "POST" as const,
      uploadId: "upload-1",
      url: "https://s3.example.test/documents",
    }),
  });
  const handlers = createDraftToolHandlers(context, dependencies);
  const first = await handlers.createEnvelopeDraft(draftInput());
  const replay = await handlers.createEnvelopeDraft(draftInput());

  assert.equal(first.isError, undefined);
  assert.deepEqual(replay.structuredContent, first.structuredContent);
  assert.equal(dependencies.created.length, 1);

  const uploadId = "00000000-0000-4000-8000-000000000001";
  dependencies.pending.set(uploadId, Buffer.from("%PDF-1.4\nfixture"));
  const uploaded = await handlers.createEnvelopeDraft(
    draftInput({
      idempotencyKey: "upload-request-1",
      pdfBase64: undefined,
      uploadId,
    }),
  );
  const uploadedReplay = await handlers.createEnvelopeDraft(
    draftInput({
      idempotencyKey: "upload-request-1",
      pdfBase64: undefined,
      uploadId,
    }),
  );
  // A S3 POST policy remains valid until expiry, so simulate a late replay
  // after the first draft deleted its pending object.
  dependencies.pending.set(uploadId, Buffer.from("%PDF-1.4\nfixture"));
  const reused = await handlers.createEnvelopeDraft(
    draftInput({
      idempotencyKey: "upload-request-2",
      pdfBase64: undefined,
      uploadId,
    }),
  );

  assert.equal(uploaded.isError, undefined);
  assert.deepEqual(
    uploadedReplay.structuredContent,
    uploaded.structuredContent,
  );
  assert.equal(reused.isError, true);
  assert.match(reused.content[0]?.text ?? "", /already been used/i);
  assert.equal(dependencies.created.length, 2);
});

test("failed draft creation releases the pending upload consumption claim", async () => {
  const dependencies = fakeDependencies();
  const createEnvelopeForApi = dependencies.createEnvelopeForApi;
  let failOnce = true;
  dependencies.createEnvelopeForApi = async (
    ...args: Parameters<typeof createEnvelopeForApi>
  ) => {
    if (failOnce) {
      failOnce = false;
      throw new DocumentImportError("invalid_type");
    }
    return createEnvelopeForApi(...args);
  };
  const handlers = createDraftToolHandlers(context, dependencies);
  const uploadId = "00000000-0000-4000-8000-000000000001";
  const args = draftInput({
    idempotencyKey: "retry-after-invalid-file",
    pdfBase64: undefined,
    uploadId,
  });
  dependencies.pending.set(uploadId, Buffer.from("%PDF-1.4\nfixture"));

  const failed = await handlers.createEnvelopeDraft(args);
  const retried = await handlers.createEnvelopeDraft(args);

  assert.equal(failed.isError, true);
  assert.match(failed.content[0]?.text ?? "", /Only PDF files/i);
  assert.equal(retried.isError, undefined);
});

test("an MCP-consumed upload is rejected by the REST uploadId claim", async () => {
  const dependencies = fakeDependencies();
  const handlers = createDraftToolHandlers(context, dependencies);
  const uploadId = "00000000-0000-4000-8000-000000000003";
  dependencies.pending.set(uploadId, Buffer.from("%PDF-1.4\nfixture"));

  const result = await handlers.createEnvelopeDraft(
    draftInput({
      idempotencyKey: "mcp-then-rest",
      pdfBase64: undefined,
      uploadId,
    }),
  );
  const createdBeforeRest = dependencies.created.length;
  let restDraftCreations = 0;
  await assert.rejects(async () => {
    await claimAndReadPendingUpload({
      key: `uploads/${context.actor.userId}/${uploadId}.pdf`,
      storageService: dependencies.createStorageService(),
      userId: context.actor.userId,
    });
    restDraftCreations += 1;
  }, /already been used/i);

  assert.equal(result.isError, undefined);
  assert.equal(dependencies.created.length, createdBeforeRest);
  assert.equal(restDraftCreations, 0);
});

test("a REST-consumed upload is rejected by MCP draft creation", async () => {
  const dependencies = fakeDependencies();
  const uploadId = "00000000-0000-4000-8000-000000000004";
  dependencies.pending.set(uploadId, Buffer.from("%PDF-1.4\nfixture"));
  const restClaimed = await claimAndReadPendingUpload({
    key: `uploads/${context.actor.userId}/${uploadId}.pdf`,
    read: async () => Buffer.from("%PDF-1.4\nfixture"),
    storageService: dependencies.createStorageService(),
    userId: context.actor.userId,
  });
  const handlers = createDraftToolHandlers(context, dependencies);

  const result = await handlers.createEnvelopeDraft(
    draftInput({
      idempotencyKey: "rest-then-mcp",
      pdfBase64: undefined,
      uploadId,
    }),
  );

  assert.deepEqual(restClaimed, {
    body: Buffer.from("%PDF-1.4\nfixture"),
    claimed: true,
  });
  assert.equal(result.isError, true);
  assert.match(result.content[0]?.text ?? "", /already been used/i);
  assert.equal(dependencies.created.length, 0);
});

test("draft tools are registered on the MCP server", async () => {
  const server = new McpServer({ name: "test", version: "1.0.0" });
  registerDraftTools(server, context, fakeDependencies());
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "draft-tool-test", version: "1.0.0" });

  try {
    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const tools = (await client.listTools()).tools;
    assert.deepEqual(tools.map(({ name }) => name).sort(), [
      "create_envelope_draft",
      "request_pdf_upload",
    ]);
    const draftTool = tools.find(
      ({ name }) => name === "create_envelope_draft",
    );
    const schemaText = JSON.stringify(draftTool?.inputSchema);
    assert.match(schemaText, /left edge/i);
    assert.match(schemaText, /top edge/i);
  } finally {
    await client.close();
  }
});

const packet = [1, 2, 3].map((n) => ({
  filename: `part-${n}.pdf`,
  uploadId: `00000000-0000-4000-8000-00000000000${n}`,
}));
function packetInput() {
  return draftInput({
    pdfBase64: undefined,
    filename: undefined,
    documents: packet,
    fields: [{ ...draftInput().fields[0], documentId: packet[1].uploadId }],
  });
}

test("creates a draft from three upload IDs", async () => {
  const deps = fakeDependencies();
  for (const doc of packet)
    deps.pending.set(doc.uploadId, Buffer.from(doc.filename));
  const handlers = createDraftToolHandlers(context, deps);
  const result = await handlers.createEnvelopeDraft(packetInput());
  assert.equal(result.isError, undefined, result.content[0].text);
  assert.deepEqual(
    (deps.created[0] as { sourcePdf: { filename: string }[] }).sourcePdf.map(
      (doc) => doc.filename,
    ),
    packet.map((doc) => doc.filename),
  );
  assert.equal(deps.pending.size, 0);
  assert.equal(
    (await handlers.createEnvelopeDraft(packetInput())).isError,
    undefined,
  );
  assert.equal(deps.created.length, 1);
});

test("releases every claimed upload when one PDF is invalid", async () => {
  const deps = fakeDependencies();
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const valid = await pdf.save();
  for (const doc of packet) deps.pending.set(doc.uploadId, valid);
  deps.pending.set(packet[2].uploadId, new Uint8Array([1]));
  const create = deps.createEnvelopeForApi;
  deps.createEnvelopeForApi = async (...args: Parameters<typeof create>) => {
    const sources = args[2] as {
      filename: string;
      body: () => Promise<Uint8Array>;
    }[];
    const documents = [];
    for (const doc of sources) {
      const body = await doc.body();
      await importPdfDocument({ filename: doc.filename, body });
      documents.push({ ...doc, body });
    }
    return create(args[0], args[1], documents, args[3], args[4]);
  };
  const handlers = createDraftToolHandlers(context, deps);
  const rejected = await handlers.createEnvelopeDraft(packetInput());
  assert.match(rejected.content[0].text, /Only PDF files/);
  assert.equal(deps.pending.size, 3);
  deps.pending.set(packet[2].uploadId, valid);
  assert.equal(
    (await handlers.createEnvelopeDraft(packetInput())).isError,
    undefined,
  );
});
