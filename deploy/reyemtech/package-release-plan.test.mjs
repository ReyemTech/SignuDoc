import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

function workflowStep(name) {
  const marker = `      - name: ${name}\n`;
  const step = publishWorkflow.split(marker)[1]?.split(/^      - /m)[0];
  assert.ok(step, `Expected the workflow step "${name}"`);
  return step;
}

test("versioned charts select the OCI registry for their planned version", (t) => {
  const releaseRegistry = publishWorkflow.match(
    /^      CHART_REGISTRY: (.+)$/m,
  )?.[1];
  const snapshotRegistry = publishWorkflow.match(
    /^      CHART_SNAPSHOT_REGISTRY: (.+)$/m,
  )?.[1];
  assert.equal(releaseRegistry, "oci://ghcr.io/reyemtech/charts");
  assert.equal(snapshotRegistry, "oci://ghcr.io/reyemtech/charts-snapshots");

  const step = workflowStep("Select the versioned chart registry");
  const script = step.split("        run: |\n")[1];
  const tempDir = mkdtempSync(join(tmpdir(), "signudoc-chart-routing-"));
  t.after(() => rmSync(tempDir, { recursive: true, force: true }));
  for (const [index, [release, expected]] of [
    [plan({ refType: "tag", refName: "v0.9.0" }), releaseRegistry],
    [plan(), releaseRegistry],
    [plan({ refType: "tag", refName: "v0.9.1-rt.42" }), releaseRegistry],
    [plan({ refName: "feature/docs" }), snapshotRegistry],
  ].entries()) {
    const envFile = join(tempDir, String(index));
    execFileSync("bash", ["-eu", "-c", script], {
      env: {
        ...process.env,
        CHART_REGISTRY: releaseRegistry,
        CHART_SNAPSHOT_REGISTRY: snapshotRegistry,
        CHART_VERSION: release.chartVersion,
        GITHUB_ENV: envFile,
      },
    });
    assert.equal(
      readFileSync(envFile, "utf8").trim(),
      `CHART_PUBLISH_REGISTRY=${expected}`,
    );
  }
});

test("versioned chart registry is used for inspection, publication and verification", () => {
  const existing = workflowStep("Check existing immutable packages");
  assert.match(
    existing,
    /chart_ref="\$\{CHART_PUBLISH_REGISTRY#oci:\/\/\}\/signudoc:\$CHART_VERSION"/,
  );
  assert.match(existing, /helm pull "\$CHART_PUBLISH_REGISTRY\/signudoc"/);

  const publish = workflowStep("Publish the OCI chart");
  assert.match(publish, /if: steps\.existing\.outputs\.chart == 'false'/);
  assert.match(
    publish,
    /helm push "\$CHART_ARCHIVE" "\$CHART_PUBLISH_REGISTRY"/,
  );

  const verify = workflowStep("Verify the published OCI chart");
  assert.match(verify, /chart_ref="\$CHART_PUBLISH_REGISTRY\/signudoc"/);
  assert.match(verify, /helm pull "\$chart_ref"/);
  assert.match(
    verify,
    /imagetools inspect "\$\{chart_ref#oci:\/\/\}:\$CHART_VERSION"/,
  );
});

test("latest chart aliases only run against the release registry", () => {
  const step = workflowStep("Move main latest aliases");
  assert.match(
    step,
    /if: env\.CHART_LATEST_TAG != '' && env\.CHART_PUBLISH_REGISTRY == env\.CHART_REGISTRY/,
  );
  assert.match(step, /chart_ref="\$CHART_REGISTRY\/signudoc"/);
});
