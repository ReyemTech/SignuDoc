import assert from "node:assert/strict";
import { test } from "node:test";
import { isMultiDocumentEnvelopesEnabled } from "./multi-document-config.ts";

test("multi-document creation requires an explicit true flag", () => {
  assert.equal(isMultiDocumentEnvelopesEnabled({}), false);
  assert.equal(
    isMultiDocumentEnvelopesEnabled({
      MULTI_DOCUMENT_ENVELOPES_ENABLED: "false",
    }),
    false,
  );
  assert.equal(
    isMultiDocumentEnvelopesEnabled({
      MULTI_DOCUMENT_ENVELOPES_ENABLED: "true",
    }),
    true,
  );
  for (const invalid of ["", "1", "TRUE", " true", "yes"]) {
    assert.throws(
      () =>
        isMultiDocumentEnvelopesEnabled({
          MULTI_DOCUMENT_ENVELOPES_ENABLED: invalid,
        }),
      /MULTI_DOCUMENT_ENVELOPES_ENABLED must be true or false/,
    );
  }
});
