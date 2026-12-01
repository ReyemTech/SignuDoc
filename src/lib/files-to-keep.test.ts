import assert from "node:assert/strict";
import { test } from "node:test";

import { describeFilesToKeep, keepPronoun } from "./files-to-keep.ts";

test("a completed envelope has a signed PDF and a certificate to keep", () => {
  assert.equal(
    describeFilesToKeep("completed"),
    "the signed PDF and the certificate",
  );
  assert.equal(keepPronoun("completed"), "them");
});

test("a declined or voided envelope has only its certificate (issue #235)", () => {
  for (const status of ["declined", "voided"]) {
    assert.equal(describeFilesToKeep(status), "the certificate");
    assert.equal(keepPronoun(status), "it");
  }
});
