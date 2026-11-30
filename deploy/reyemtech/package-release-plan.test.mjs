import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { planPackageRelease, rtReleaseTag } from "./package-release-plan.mjs";

const commit = "a".repeat(40);
const version = "0.9.0";
const runNumber = 42;
const publishWorkflow = readFileSync(
  new URL("../../.github/workflows/publish-packages.yml", import.meta.url),
  "utf8",
);
const argoExample = readFileSync(
  new URL("./argocd-application.yaml.example", import.meta.url),
  "utf8",
);

function plan(overrides = {}) {
  return planPackageRelease({
    refType: "branch",
    refName: "main",
    commit,
    appVersion: version,
    runNumber,
    versionTagExists: false,
    releaseExists: false,
    ...overrides,
  });
}

test("main builds publish a unique RT release above the app's stable version", () => {
  assert.deepEqual(plan(), {
    releaseTag: "v0.9.1-rt.42",
    createTag: true,
    createRelease: true,
    imageTags: [commit, "0.9.1-rt.42", "latest"],
    chartVersion: "0.9.1-rt.42",
    chartLatestTag: "0.9.1-rt.42",
    isPrerelease: true,
  });
});

test("rerunning a main workflow run reuses its immutable RT version", () => {
  assert.deepEqual(plan({ versionTagExists: true, releaseExists: true }), {
    releaseTag: "v0.9.1-rt.42",
    createTag: false,
    createRelease: false,
    imageTags: [commit, "0.9.1-rt.42", "latest"],
    chartVersion: "0.9.1-rt.42",
    chartLatestTag: "0.9.1-rt.42",
    isPrerelease: true,
  });
});

test("successive main runs advance the RT sequence", () => {
  assert.deepEqual(plan({ runNumber: 43 }), {
    releaseTag: "v0.9.1-rt.43",
    createTag: true,
    createRelease: true,
    imageTags: [commit, "0.9.1-rt.43", "latest"],
    chartVersion: "0.9.1-rt.43",
    chartLatestTag: "0.9.1-rt.43",
    isPrerelease: true,
  });
});

test("a tag-triggered RT retry publishes the version from its tag only", () => {
  assert.deepEqual(
    plan({
      refType: "tag",
      refName: "v0.9.1-rt.42",
      versionTagExists: true,
      releaseExists: false,
    }),
    {
      releaseTag: "v0.9.1-rt.42",
      createTag: false,
      createRelease: true,
      imageTags: [commit, "0.9.1-rt.42"],
      chartVersion: "0.9.1-rt.42",
      chartLatestTag: null,
      isPrerelease: true,
    },
  );
});

test("historical stable version tags publish unchanged without moving latest", () => {
  assert.deepEqual(
    plan({
      refType: "tag",
      refName: "v0.9.0",
      versionTagExists: true,
      releaseExists: true,
    }),
    {
      releaseTag: "v0.9.0",
      createTag: false,
      createRelease: false,
      imageTags: [commit, "0.9.0"],
      chartVersion: "0.9.0",
      chartLatestTag: null,
      isPrerelease: false,
    },
  );
});

test("RT tags with an unexpected app-version base are rejected", () => {
  assert.throws(
    () => plan({ refType: "tag", refName: "v0.9.0-rt.42" }),
    /does not match the RT version for app 0\.9\.0/,
  );
});

test("manual non-main builds publish only immutable snapshots", () => {
  assert.deepEqual(plan({ refName: "feature/docs" }), {
    releaseTag: "v0.9.0",
    createTag: false,
    createRelease: false,
    imageTags: [commit],
    chartVersion: `0.9.0-sha-${commit}`,
    chartLatestTag: null,
    isPrerelease: false,
  });
});

test("invalid app versions, run numbers, and short SHAs are rejected", () => {
  assert.throws(() => plan({ appVersion: "v0.9.0" }), /stable SemVer/);
  assert.throws(() => plan({ runNumber: 0 }), /positive integer/);
  assert.throws(() => plan({ runNumber: 1.2 }), /positive integer/);
  assert.throws(() => plan({ commit: "abc123" }), /full commit SHA/);
  assert.throws(
    () => plan({ versionTagExists: false, releaseExists: true }),
    /exists without its Git tag/,
  );
});

test("RT tags use the next patch version and the workflow run number", () => {
  assert.equal(rtReleaseTag("0.9.0", 42), "v0.9.1-rt.42");
  assert.equal(rtReleaseTag("1.4.9", 105), "v1.4.10-rt.105");
  assert.throws(() => rtReleaseTag("0.9.0", "42"), /positive integer/);
});

test("the workflow plans RT tags with the run number and marks releases prerelease", () => {
  assert.match(publishWorkflow, /github\.run_number/);
  assert.match(publishWorkflow, /--prerelease/);
});

test("the Argo example tracks stable and prerelease charts", () => {
  assert.match(argoExample, /targetRevision: "0\.\*-0"/);
});

test("rerunning an older main build cannot move latest backwards", () => {
  assert.match(publishWorkflow, /commits\/main.*--jq \.sha/);
  assert.match(
    publishWorkflow,
    /Skipping latest aliases because \$COMMIT is no longer the main branch head/,
  );
});

test("the ORAS chart alias uses a registry reference without oci scheme", () => {
  assert.match(
    publishWorkflow,
    /oras tag "\$\{chart_ref#oci:\/\/\}:\$CHART_VERSION" latest/,
  );
});
