import assert from "node:assert/strict";
import { test } from "node:test";

import { draftSignerSchema } from "./schemas/signer.ts";
import {
  describeEmailProblem,
  describeNameProblem,
} from "./recipient-validation.ts";

test("names and addresses the server refuses are caught first (issue #211)", () => {
  assert.equal(describeNameProblem(" "), "Name is required");
  assert.equal(
    describeNameProblem("a".repeat(121)),
    "Use 120 characters or fewer",
  );
  assert.equal(describeNameProblem("a".repeat(120)), null);
  assert.equal(
    describeEmailProblem(`${"e".repeat(310)}@example.com`),
    "Use 320 characters or fewer",
  );
  assert.equal(describeEmailProblem("a@b.c"), "Enter a valid email address");
  assert.equal(describeEmailProblem(""), "Enter a valid email address");
  assert.equal(describeEmailProblem(" avery@example.com "), null);
});

test("what the wizard accepts, the draft signer rules accept too", () => {
  for (const [name, email] of [
    ["Avery Sender", "avery@example.com"],
    ["a".repeat(120), "avery@example.com"],
    ["Avery Sender", "a@b.c"],
    ["a".repeat(121), "avery@example.com"],
    ["Avery Sender", `${"e".repeat(310)}@example.com`],
  ] as const) {
    const wizardAccepts =
      describeNameProblem(name) === null &&
      describeEmailProblem(email) === null;

    assert.equal(
      wizardAccepts,
      draftSignerSchema.safeParse({ email, name }).success,
      `${name.slice(0, 12)} / ${email.slice(0, 12)}`,
    );
  }
});
