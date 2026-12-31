import assert from "node:assert/strict";
import test from "node:test";

import {
  fieldPlacementListSchema,
  fieldPlacementSchema,
  replaceFieldsResponseSchema,
  signingFieldSubmissionSchema,
} from "./field.ts";

const placement = {
  height: 0.05,
  page: 1,
  signerId: "signer-1",
  width: 0.2,
  x: 0.1,
  y: 0.1,
};

test("fields that fill themselves in or are the signature are always required", () => {
  for (const type of ["signature", "initials", "date", "name"] as const) {
    assert.equal(
      fieldPlacementSchema.safeParse({ ...placement, required: false, type })
        .success,
      false,
      `an optional ${type} field was accepted`,
    );
    assert.equal(
      fieldPlacementSchema.safeParse({ ...placement, type }).success,
      true,
      `a ${type} field with omitted required was refused`,
    );
    assert.equal(
      fieldPlacementSchema.safeParse({ ...placement, required: true, type })
        .success,
      true,
      `a ${type} field with required: true was refused`,
    );
  }
});

test("interactive non-signature fields may be optional", () => {
  for (const candidate of [
    { ...placement, required: false, type: "text" as const },
    { ...placement, required: false, type: "checkbox" as const },
    { ...placement, required: false, type: "number" as const },
    {
      ...placement,
      options: ["Yes", "No"],
      required: false,
      type: "dropdown" as const,
    },
    {
      ...placement,
      groupId: "choice",
      required: false,
      type: "radio" as const,
    },
  ]) {
    assert.equal(
      fieldPlacementSchema.safeParse(candidate).success,
      true,
      `an optional ${candidate.type} field was refused`,
    );
  }
});

test("dropdown choices accept 80-code-point emoji strings and refuse lone surrogates", () => {
  const eightyWithEmoji = `${"a".repeat(79)}😀`;
  const eightyOneWithEmoji = `${"a".repeat(80)}😀`;
  const loneHighSurrogate = `${"a".repeat(79)}\ud83d`;
  const loneLowSurrogate = `${"a".repeat(79)}\ude00`;

  assert.equal(
    fieldPlacementSchema.safeParse({
      ...placement,
      options: [eightyWithEmoji, "No"],
      type: "dropdown",
    }).success,
    true,
  );

  assert.equal(
    signingFieldSubmissionSchema.safeParse({
      fieldId: "field-1",
      type: "dropdown",
      value: eightyWithEmoji,
    }).success,
    true,
  );

  assert.equal(
    replaceFieldsResponseSchema.safeParse({
      envelopeId: "env-1",
      fields: [
        {
          ...placement,
          id: "field-1",
          options: [eightyWithEmoji, "No"],
          type: "dropdown",
        },
      ],
      fieldsRevision: 1,
      redirectPath: "/envelopes/env-1/review",
      updatedAt: 1700000000,
    }).success,
    true,
  );

  assert.equal(
    fieldPlacementSchema.safeParse({
      ...placement,
      options: [eightyOneWithEmoji],
      type: "dropdown",
    }).success,
    false,
  );

  for (const broken of [loneHighSurrogate, loneLowSurrogate]) {
    assert.equal(
      fieldPlacementSchema.safeParse({
        ...placement,
        options: [broken],
        type: "dropdown",
      }).success,
      false,
    );

    assert.equal(
      signingFieldSubmissionSchema.safeParse({
        fieldId: "field-1",
        type: "dropdown",
        value: broken,
      }).success,
      false,
    );

    assert.equal(
      fieldPlacementSchema.safeParse({
        ...placement,
        groupId: "group-1",
        label: broken,
        type: "radio",
      }).success,
      false,
    );
  }
});

test("a grouped checkbox carries its group's rule, and only a grouped checkbox does", () => {
  const box = { ...placement, groupId: "boxes", type: "checkbox" as const };
  const accepts = (candidate: object) =>
    fieldPlacementSchema.safeParse(candidate).success;

  assert.equal(
    accepts({ ...box, selectionCount: 1, selectionRule: "at_least" }),
    true,
  );
  assert.equal(
    accepts({
      ...box,
      required: false,
      selectionCount: 5,
      selectionRule: "at_most",
    }),
    true,
  );
  assert.equal(accepts({ ...box, selectionRule: "all" }), true);

  // A group without a rule, a rule without a group, a count that does not
  // go with the rule, and a requirement the rule contradicts.
  assert.equal(accepts(box), false);
  assert.equal(
    accepts({
      ...placement,
      selectionCount: 1,
      selectionRule: "at_least",
      type: "checkbox",
    }),
    false,
  );
  assert.equal(accepts({ ...box, selectionRule: "exactly" }), false);
  assert.equal(
    accepts({ ...box, selectionCount: 2, selectionRule: "all" }),
    false,
  );
  assert.equal(
    accepts({ ...box, selectionCount: 0, selectionRule: "at_least" }),
    false,
  );
  assert.equal(
    accepts({ ...box, selectionCount: 3, selectionRule: "at_most" }),
    false,
  );
  assert.equal(
    accepts({
      ...box,
      required: false,
      selectionCount: 1,
      selectionRule: "at_least",
    }),
    false,
  );
  // Other fields still have no group.
  assert.equal(accepts({ ...placement, groupId: "g", type: "text" }), false);
});

test("the boxes of a checkbox group agree on their signer and their rule", () => {
  const box = (extra: object) => ({
    ...placement,
    groupId: "boxes",
    selectionCount: 1,
    selectionRule: "at_least",
    type: "checkbox",
    ...extra,
  });
  const accepts = (fields: object[]) =>
    fieldPlacementListSchema.safeParse(fields).success;

  assert.equal(accepts([box({}), box({ y: 0.3 })]), true);
  assert.equal(accepts([box({}), box({ selectionCount: 2 })]), false);
  assert.equal(accepts([box({}), box({ signerId: "signer-2" })]), false);
  assert.equal(
    accepts([box({}), { ...placement, groupId: "boxes", type: "radio" }]),
    false,
  );
  assert.equal(
    accepts(Array.from({ length: 21 }, (_, index) => box({ y: index / 30 }))),
    false,
  );
});
