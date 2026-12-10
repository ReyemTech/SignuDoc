import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";

import {
  createEnvelopeOrganizationSchema,
  envelopeOrganizationChoicesSchema,
  envelopeOrganizationSchema,
  personalEnvelopeFolderNameSchema,
  personalEnvelopeTagNameSchema,
  renamePersonalEnvelopeFolderSchema,
  renamePersonalEnvelopeTagSchema,
  setEnvelopeOrganizationSchema,
} from "./schemas/envelope-organization.ts";

for (const { kind, limit, nameSchema, renameSchema } of [
  {
    kind: "folder",
    limit: 80,
    nameSchema: personalEnvelopeFolderNameSchema,
    renameSchema: renamePersonalEnvelopeFolderSchema,
  },
  {
    kind: "tag",
    limit: 40,
    nameSchema: personalEnvelopeTagNameSchema,
    renameSchema: renamePersonalEnvelopeTagSchema,
  },
] as const) {
  test(`${kind} names are trimmed before enforcing their length limit`, () => {
    const name = "x".repeat(limit);
    assert.equal(nameSchema.parse(`  ${name}  `), name);
    assert.equal(nameSchema.safeParse(" \t ").success, false);
    assert.equal(nameSchema.safeParse("x".repeat(limit + 1)).success, false);
    assert.deepEqual(renameSchema.parse({ name: " Pending " }), {
      name: "Pending",
    });
    assert.equal(
      renameSchema.safeParse({ name: "x".repeat(limit + 1) }).success,
      false,
    );
  });

  test(`${kind} name limits count Unicode code points after trimming`, () => {
    const name = `${"x".repeat(limit - 1)}🚀`;
    assert.deepEqual(
      createEnvelopeOrganizationSchema.parse({ kind, name: `  ${name}  ` }),
      { kind, name },
    );
    assert.deepEqual(renameSchema.parse({ name: `  ${name}  ` }), { name });

    const overLimit = `${name}x`;
    assert.equal(
      createEnvelopeOrganizationSchema.safeParse({ kind, name: overLimit })
        .success,
      false,
    );
    assert.equal(renameSchema.safeParse({ name: overLimit }).success, false);
  });

  test(`${kind} names reject embedded NUL characters`, () => {
    const name = "Con\0tracts";
    assert.equal(
      createEnvelopeOrganizationSchema.safeParse({ kind, name }).success,
      false,
    );
    assert.equal(renameSchema.safeParse({ name }).success, false);
  });
}

test("create requests require a folder or tag kind and apply its own name limit", () => {
  assert.deepEqual(
    createEnvelopeOrganizationSchema.parse({
      kind: "folder",
      name: ` ${"x".repeat(80)} `,
    }),
    { kind: "folder", name: "x".repeat(80) },
  );
  assert.deepEqual(
    createEnvelopeOrganizationSchema.parse({ kind: "tag", name: " Ready " }),
    { kind: "tag", name: "Ready" },
  );
  assert.equal(
    createEnvelopeOrganizationSchema.safeParse({
      kind: "tag",
      name: "x".repeat(41),
    }).success,
    false,
  );
  for (const kind of [undefined, "label", "Folder", "tags"]) {
    assert.equal(
      createEnvelopeOrganizationSchema.safeParse({ kind, name: "Ready" })
        .success,
      false,
    );
  }
});

test("assignments accept a null folder and up to 20 distinct tag IDs", () => {
  const tagIds = Array.from({ length: 20 }, () => randomUUID());
  assert.deepEqual(
    setEnvelopeOrganizationSchema.parse({ folderId: null, tagIds }),
    { folderId: null, tagIds },
  );
  assert.equal(
    setEnvelopeOrganizationSchema.safeParse({
      folderId: null,
      tagIds: [...tagIds, randomUUID()],
    }).success,
    false,
  );
});

test("assignments reject invalid IDs and duplicate spellings of the same UUID", () => {
  const id = "93c7f071-107a-4f78-981b-2213f47e8eac";
  assert.deepEqual(
    setEnvelopeOrganizationSchema.parse({
      folderId: id.toUpperCase(),
      tagIds: [],
    }),
    { folderId: id, tagIds: [] },
  );
  for (const input of [
    { folderId: "unfiled", tagIds: [] },
    { folderId: id, tagIds: ["not-a-uuid"] },
    { folderId: id, tagIds: [id, id] },
    { folderId: id, tagIds: [id, id.toUpperCase()] },
  ]) {
    assert.equal(setEnvelopeOrganizationSchema.safeParse(input).success, false);
  }
});

test("responses validate label IDs and support an unfiled envelope", () => {
  const folder = { id: randomUUID(), name: "Contracts" };
  const tag = { id: randomUUID(), name: "Ready" };
  assert.deepEqual(
    envelopeOrganizationChoicesSchema.parse({ folders: [folder], tags: [tag] }),
    { folders: [folder], tags: [tag] },
  );
  assert.deepEqual(
    envelopeOrganizationSchema.parse({ folder: null, tags: [] }),
    {
      folder: null,
      tags: [],
    },
  );
  assert.equal(
    envelopeOrganizationSchema.safeParse({
      folder: { id: "not-a-uuid", name: "Contracts" },
      tags: [tag],
    }).success,
    false,
  );
});
