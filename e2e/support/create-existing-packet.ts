// Fixtures for a rollback run under their own Node process. Playwright keeps
// the app's rollout flag off while these source documents are created.
import { readFile } from "node:fs/promises";
import path from "node:path";
import pg from "pg";
import { createDraftEnvelope } from "../../src/lib/envelopes.ts";

const [userId, ...paths] = process.argv.slice(2);
const database = new pg.Pool({
  connectionString: process.env.E2E_DATABASE_URL,
});
try {
  const documents = await Promise.all(
    paths.map(async (file) => ({
      body: await readFile(file),
      filename: path.basename(file),
    })),
  );
  const saved = await createDraftEnvelope(
    userId,
    { title: "Packet preparation", documents },
    { database },
  );
  process.stdout.write(
    JSON.stringify({
      envelopeId: saved.envelope.id,
      documentIds: saved.documents.map((doc) => doc.id),
    }),
  );
} finally {
  await database.end();
}
