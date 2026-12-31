import assert from "node:assert/strict";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";

import type pg from "pg";

import { replaceDbPoolForTests } from "./db/connection.ts";
import { openTestDatabase } from "./db/test-database.ts";
import { isReadableCertificatePem } from "./services/pdf-seal.ts";
import {
  encryptPrivateKey,
  getSealIdentity,
  resetSealIdentityCache,
  secretKeyFor,
} from "./services/seal-identity.ts";

// The install's own seal key against a real Postgres. An older install
// could store a certificate it cannot read back (a Thai organization name
// written as PrintableString); the next seal retires it and makes a
// readable one instead of failing every time. Run with `npm run test:db`.

const env = { BETTER_AUTH_SECRET: "s".repeat(40) };

type SealKeyRow = {
  certificate_pem: string;
  encrypted_private_key: string;
  id: string;
  retired_at: number | null;
};

let database: pg.Pool;
let replaced: pg.Pool | null = null;
let rowsBefore: SealKeyRow[] = [];

before(async () => {
  database = await openTestDatabase();
  // Settings are read through the app's own pool: point it at this one.
  replaced = replaceDbPoolForTests(database);

  const existing = await database.query<SealKeyRow>(
    "select id, certificate_pem, encrypted_private_key, retired_at from seal_keys",
  );

  rowsBefore = existing.rows;
});

after(async () => {
  resetSealIdentityCache();
  await database.query("delete from seal_keys");

  for (const row of rowsBefore) {
    await database.query(
      `
        insert into seal_keys (id, certificate_pem, encrypted_private_key, created_at, retired_at)
        values ($1, $2, $3, 0, $4)
      `,
      [row.id, row.certificate_pem, row.encrypted_private_key, row.retired_at],
    );
  }

  if (replaced) {
    replaceDbPoolForTests(replaced);
  }

  await database.end();
});

test("a stored seal key whose certificate cannot be read is replaced", async () => {
  resetSealIdentityCache();
  await database.query("delete from seal_keys");

  const { privateKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
  const brokenId = randomUUID();

  // The key decrypts, but the certificate is not one forge can parse.
  await database.query(
    `
      insert into seal_keys (id, certificate_pem, encrypted_private_key, created_at)
      values ($1, $2, $3, 0)
    `,
    [
      brokenId,
      "-----BEGIN CERTIFICATE-----\nMAMCAQA=\n-----END CERTIFICATE-----\n",
      encryptPrivateKey(privateKey, secretKeyFor("signudoc/seal-key/v1", env)),
    ],
  );

  const identity = await getSealIdentity({ database, env });

  assert.equal(
    isReadableCertificatePem(identity.certificateChainPem[0]!),
    true,
  );
  assert.notEqual(identity.privateKeyPem, privateKey);

  const rows = await database.query<SealKeyRow>(
    "select id, certificate_pem, encrypted_private_key, retired_at from seal_keys",
  );
  const broken = rows.rows.find((row) => row.id === brokenId);
  const live = rows.rows.filter((row) => row.retired_at === null);

  assert.notEqual(broken?.retired_at, null);
  assert.equal(live.length, 1);
  assert.equal(live[0]!.certificate_pem, identity.certificateChainPem[0]);

  // The replacement is kept and used again, not made afresh each time.
  resetSealIdentityCache();

  const again = await getSealIdentity({ database, env });

  assert.equal(again.certificateChainPem[0], identity.certificateChainPem[0]);
  assert.equal(again.privateKeyPem, identity.privateKeyPem);
  resetSealIdentityCache();
});
