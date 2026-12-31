import assert from "node:assert/strict";
import { test } from "node:test";

import {
  describeSharedEmailSameStep,
  duplicateCopyRecipientEmailMessage,
  duplicateSignerEmailMessage,
  replaceSignersSchema,
  sharedEmailAddresses,
  sharedEmailSameStepMessage,
  signerIdentityKey,
  signerListSchema,
  signersSharingEmail,
} from "./signer.ts";

test("two signers may share an email address when their names differ", () => {
  // A couple with one inbox: each still gets their own link and fields.
  const parsed = signerListSchema.safeParse([
    { email: "lee.family@example.com", name: "Sam Lee" },
    { email: "Lee.Family@example.com", name: "Alex Lee" },
  ]);

  assert.equal(parsed.success, true);
});

test("the same name at the same address is one person entered twice", () => {
  const parsed = signerListSchema.safeParse([
    { email: "lee.family@example.com", name: "Sam Lee" },
    { email: " LEE.family@example.com ", name: " sam   lee " },
  ]);

  assert.equal(parsed.success, false);
  assert.deepEqual(
    parsed.error?.issues.map((issue) => [issue.path, issue.message]),
    [[[1, "email"], duplicateSignerEmailMessage]],
  );
});

test("a copy recipient still cannot share a signer's address", () => {
  const parsed = replaceSignersSchema.safeParse({
    copyRecipients: [{ email: "lee.family@example.com", name: "Office" }],
    signers: [{ email: "lee.family@example.com", name: "Sam Lee" }],
  });

  assert.equal(parsed.success, false);
  assert.equal(
    parsed.error?.issues[0]?.message,
    duplicateCopyRecipientEmailMessage,
  );
});

test("a signer is told apart by address and name, ignoring case and extra spaces", () => {
  assert.equal(
    signerIdentityKey({ email: " A@Example.com", name: "Ann  Lee " }),
    signerIdentityKey({ email: "a@example.com", name: "ann lee" }),
  );
  assert.notEqual(
    signerIdentityKey({ email: "a@example.com", name: "Ann Lee" }),
    signerIdentityKey({ email: "a@example.com", name: "Bo Lee" }),
  );
});

test("shared addresses are found, and the signers who have them", () => {
  const signers = [
    { email: "lee.family@example.com", id: "s1", name: "Sam Lee" },
    { email: "pat@example.com", id: "s2", name: "Pat" },
    { email: "LEE.FAMILY@example.com ", id: "s3", name: "Alex Lee" },
    { email: "", id: "s4", name: "Not typed yet" },
    { email: "", id: "s5", name: "Nor this one" },
  ];

  assert.deepEqual(
    [...sharedEmailAddresses(signers)],
    ["lee.family@example.com"],
  );
  assert.deepEqual([...signersSharingEmail(signers)].sort(), ["s1", "s3"]);
});

test("signers who share an address cannot sign in the same step", () => {
  assert.equal(
    describeSharedEmailSameStep([
      { email: "lee@example.com", name: "Sam Lee", step: 1 },
      { email: "kim@example.com", name: "Kim Park", step: 1 },
      { email: " LEE@example.com", name: "Alex Lee", step: 1 },
    ]),
    sharedEmailSameStepMessage("Sam Lee", "Alex Lee"),
  );

  // One after the other: each gets their own invitation in turn.
  assert.equal(
    describeSharedEmailSameStep([
      { email: "lee@example.com", name: "Sam Lee", step: 1 },
      { email: "kim@example.com", name: "Kim Park", step: 1 },
      { email: "lee@example.com", name: "Alex Lee", step: 2 },
    ]),
    null,
  );
});
