import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

const metadataUrl = new URL("./artifacthub-repo.yml", import.meta.url);
const publishWorkflow = readFileSync(
  new URL("../../.github/workflows/publish-packages.yml", import.meta.url),
  "utf8",
);

test("Artifact Hub metadata verifies the chart repository and ignores SHA snapshots only", () => {
  assert.ok(existsSync(metadataUrl), "Artifact Hub repository metadata exists");
  const metadata = readFileSync(metadataUrl, "utf8");
  assert.match(metadata, /^repositoryID: 8cdeb5f9-62fc-4489-9187-98191b3780fc$/m);
  assert.match(metadata, /ignore:\s*\n\s*- name: signudoc\n\s+version: ['"]?-sha-['"]?/);
  const ignoredVersion = /-sha-/;
  assert.equal(ignoredVersion.test("0.9.5-sha-" + "a".repeat(40)), true);
  assert.equal(ignoredVersion.test("0.9.5"), false);
  assert.equal(ignoredVersion.test("0.9.6-rt.42"), false);
});

test("the publish workflow uploads repository metadata after chart verification", () => {
  const verified = publishWorkflow.indexOf("- name: Verify the published OCI chart");
  const metadataPush = publishWorkflow.indexOf("oras push", verified);
  assert.notEqual(verified, -1);
  assert.notEqual(metadataPush, -1);
  assert.ok(metadataPush > verified);
  assert.match(
    publishWorkflow,
    /oras push "\$\{CHART_REGISTRY#oci:\/\/\}\/signudoc:artifacthub\.io"/,
  );
  assert.match(publishWorkflow, /application\/vnd\.cncf\.artifacthub\.repository-metadata\.layer\.v1\.yaml/);
});
