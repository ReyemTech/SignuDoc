import { pathToFileURL } from "node:url";
import { PDFDocument } from "pdf-lib";
import pg from "pg";
import {
  createDraftEnvelope,
  replaceDraftEnvelopeFields,
  replaceDraftEnvelopeSigners,
  sendDraftEnvelope,
} from "../../src/lib/envelopes.ts";
import { issueSigningLink } from "../../src/lib/services/signing-links.ts";

export async function fixtureLink(database: pg.Pool, signerId: string) {
  const link = await issueSigningLink({ expiresInSeconds: 3600 });
  await database.query(
    "update signers set signing_token_hash=$1, signing_token_expires_at=$2 where id=$3",
    [link.tokenHash, link.exp, signerId],
  );
  return link.token;
}

export async function createSignerPacket(
  database: pg.Pool,
  userId: string,
  {
    reviewerFirst = false,
    radioChoices = false,
    delivery = false,
  }: {
    reviewerFirst?: boolean;
    radioChoices?: boolean;
    delivery?: boolean;
  } = {},
) {
  const documents = await Promise.all(
    [
      "Agreement.pdf",
      "Schedule.pdf",
      delivery ? "Agreement.pdf" : "Notes.pdf",
    ].map(async (filename, index) => {
      const pdf = await PDFDocument.create();
      pdf.addPage(index === 1 ? [792, 612] : [612, 792]).drawText(filename);
      return { filename, body: await pdf.save() };
    }),
  );
  const draft = await createDraftEnvelope(
    userId,
    { title: "Review the packet", documents },
    { database },
  );
  const envelopeId = draft.envelope.id;
  const documentIds = draft.documents.map((doc) => doc.id);
  const parties = [
    { name: "Packet Signer", email: "signer@example.test" },
    { name: "Packet Reviewer", email: `reviewer-${userId}@example.test` },
  ];
  const saved = await replaceDraftEnvelopeSigners(
    userId,
    envelopeId,
    {
      signers: reviewerFirst ? parties.reverse() : parties,
      ...(delivery
        ? {
            copyRecipients: [
              { name: "Watcher", email: `watcher-${userId}@example.test` },
            ],
          }
        : {}),
    },
    database,
  );
  const signerId = saved.signers.find((s) => s.name === "Packet Signer")!.id!;
  const reviewerId = saved.signers.find(
    (s) => s.name === "Packet Reviewer",
  )!.id!;
  const { fields } = await replaceDraftEnvelopeFields(
    userId,
    envelopeId,
    {
      fields: [
        ...documentIds.slice(0, 2).map((documentId) => ({
          documentId,
          signerId,
          type: "signature",
          page: 1,
          required: true,
          x: 0.1,
          y: 0.1,
          width: 0.4,
          height: 0.1,
        })),
        ...(radioChoices
          ? documentIds.slice(0, 2).flatMap((documentId) =>
              ["Yes", "No"].map((label, index) => ({
                documentId,
                signerId,
                type: "radio",
                groupId: "decision",
                label,
                page: 1,
                required: true,
                x: 0.1 + index * 0.15,
                y: 0.45,
                width: 0.035,
                height: 0.035,
              })),
            )
          : []),
        {
          documentId: documentIds[2],
          signerId: reviewerId,
          type: "text",
          page: 1,
          required: false,
          x: 0.1,
          y: 0.1,
          width: 0.4,
          height: 0.1,
        },
      ],
    },
    database,
  );
  await sendDraftEnvelope(
    userId,
    envelopeId,
    { senderEmail: "sender@example.test", senderName: "Packet Sender" },
    { database },
  );
  return {
    envelopeId,
    documentIds,
    signerId,
    reviewerId,
    fieldIds: fields.filter((f) => f.type === "signature").map((f) => f.id!),
    choices: fields.filter((field) => field.type === "radio"),
    token: await fixtureLink(database, reviewerFirst ? reviewerId : signerId),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const database = new pg.Pool({
    connectionString: process.env.E2E_DATABASE_URL,
  });
  globalThis.__signudocPgPool = database;
  try {
    console.log(
      JSON.stringify(
        await createSignerPacket(database, process.argv[2], {
          delivery: process.argv.includes("--delivery"),
          radioChoices: process.argv.includes("--radio-choices"),
        }),
      ),
    );
  } finally {
    await database.end();
  }
}
