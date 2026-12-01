import assert from "node:assert/strict";
import test from "node:test";
import { verifyImagePlatformManifest } from "./verify-image-platforms.mjs";

const revision = "0123456789abcdef0123456789abcdef01234567";
const amd64Digest = `sha256:${"a".repeat(64)}`;
const arm64Digest = `sha256:${"b".repeat(64)}`;

function imageIndex(manifests = []) {
  return { schemaVersion: 2, manifests };
}

function platformManifest(architecture, digest) {
  return {
    digest,
    platform: { architecture, os: "linux" },
  };
}

function imageConfig(revisionLabel = revision) {
  return {
    config: {
      Labels: { "org.opencontainers.image.revision": revisionLabel },
    },
  };
}

test("verifies amd64 and arm64 child images carry the requested source revision", () => {
  assert.deepEqual(
    verifyImagePlatformManifest(
      imageIndex([
        platformManifest("amd64", amd64Digest),
        platformManifest("arm64", arm64Digest),
      ]),
      {
        [amd64Digest]: imageConfig(),
        [arm64Digest]: imageConfig(),
      },
      revision,
    ),
    [
      { platform: "linux/amd64", digest: amd64Digest },
      { platform: "linux/arm64", digest: arm64Digest },
    ],
  );
});

test("rejects an image index that omits either required architecture", () => {
  assert.throws(
    () =>
      verifyImagePlatformManifest(
        imageIndex([platformManifest("amd64", amd64Digest)]),
        { [amd64Digest]: imageConfig() },
        revision,
      ),
    /exactly one linux\/arm64 manifest/,
  );
});

test("rejects duplicate child manifests for a required architecture", () => {
  assert.throws(
    () =>
      verifyImagePlatformManifest(
        imageIndex([
          platformManifest("amd64", amd64Digest),
          platformManifest("amd64", arm64Digest),
          platformManifest("arm64", `sha256:${"c".repeat(64)}`),
        ]),
        {},
        revision,
      ),
    /exactly one linux\/amd64 manifest/,
  );
});

test("rejects a child image built from a different source revision", () => {
  assert.throws(
    () =>
      verifyImagePlatformManifest(
        imageIndex([
          platformManifest("amd64", amd64Digest),
          platformManifest("arm64", arm64Digest),
        ]),
        {
          [amd64Digest]: imageConfig(),
          [arm64Digest]: imageConfig(
            "fedcba9876543210fedcba9876543210fedcba98",
          ),
        },
        revision,
      ),
    /linux\/arm64 image revision label must be/,
  );
});
