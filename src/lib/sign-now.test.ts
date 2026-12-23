import assert from "node:assert/strict";
import test from "node:test";

import { findSignNowSigner } from "./sign-now.ts";

const sender = "Sam.Sender@example.com";

function signer(
  id: string,
  email: string,
  signingStep: number,
  role: "approver" | "signer" | null = "signer",
) {
  return { email, id, role, signOrder: Number(id), signingStep };
}

test("offers the sender's own signer when everyone signs at the same time", () => {
  const signers = [
    signer("1", "alex@example.com", 1),
    signer("2", "sam.sender@example.com", 1),
  ];

  assert.equal(findSignNowSigner(signers, sender)?.id, "2");
});

test("offers it when the sender is the only signer", () => {
  assert.equal(
    findSignNowSigner([signer("1", " SAM.SENDER@example.com ", 1)], sender)?.id,
    "1",
  );
});

test("treats a signer without a role as a signer", () => {
  assert.equal(
    findSignNowSigner([signer("1", "sam.sender@example.com", 1, null)], sender)
      ?.id,
    "1",
  );
});

test("does not offer it on an envelope signed in order", () => {
  const signers = [
    signer("1", "sam.sender@example.com", 1),
    signer("2", "alex@example.com", 2),
  ];

  assert.equal(findSignNowSigner(signers, sender), null);
});

test("does not offer it when steps are mixed, even in the first step", () => {
  const signers = [
    signer("1", "sam.sender@example.com", 1),
    signer("2", "alex@example.com", 1),
    signer("3", "kim@example.com", 2),
  ];

  assert.equal(findSignNowSigner(signers, sender), null);
});

test("does not offer it when the sender is not in the signing order", () => {
  const signers = [
    signer("1", "alex@example.com", 1),
    signer("2", "kim@example.com", 1),
  ];

  assert.equal(findSignNowSigner(signers, sender), null);
});

test("does not offer it when the sender only approves", () => {
  const signers = [
    signer("1", "alex@example.com", 1),
    signer("2", "sam.sender@example.com", 1, "approver"),
  ];

  assert.equal(findSignNowSigner(signers, sender), null);
});

test("does not offer it when two signers share the sender's address", () => {
  const signers = [
    signer("1", "sam.sender@example.com", 1),
    signer("2", "sam.sender@example.com", 1),
  ];

  assert.equal(findSignNowSigner(signers, sender), null);
});

test("does not offer it without signers or a sender address", () => {
  assert.equal(findSignNowSigner([], sender), null);
  assert.equal(
    findSignNowSigner([signer("1", "sam.sender@example.com", 1)], "  "),
    null,
  );
});
