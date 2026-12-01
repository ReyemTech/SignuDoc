import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const requiredPlatforms = ["linux/amd64", "linux/arm64"];
const revisionLabel = "org.opencontainers.image.revision";
const digestPattern = /^sha256:[0-9a-f]{64}$/;
const revisionPattern = /^[0-9a-f]{40}$/;

function requiredDescriptors(index) {
  if (!Array.isArray(index?.manifests)) {
    throw new Error("image index must contain a manifests array");
  }

  return requiredPlatforms.map((platform) => {
    const [os, architecture] = platform.split("/");
    const matches = index.manifests.filter(
      (manifest) =>
        manifest.platform?.os === os &&
        manifest.platform?.architecture === architecture,
    );
    if (matches.length !== 1) {
      throw new Error(
        `image index must contain exactly one ${platform} manifest; found ${matches.length}`,
      );
    }

    const [manifest] = matches;
    if (!digestPattern.test(manifest.digest ?? "")) {
      throw new Error(`${platform} manifest has an invalid sha256 digest`);
    }
    return { platform, digest: manifest.digest };
  });
}

export function verifyImagePlatformManifest(
  index,
  imageConfigs,
  expectedRevision,
) {
  if (!revisionPattern.test(expectedRevision ?? "")) {
    throw new Error(
      "expected source revision must be a full 40-character commit SHA",
    );
  }

  const verified = requiredDescriptors(index);
  for (const { platform, digest } of verified) {
    const image = imageConfigs?.[digest];
    const actualRevision =
      image?.config?.Labels?.[revisionLabel] ??
      image?.config?.labels?.[revisionLabel];
    if (actualRevision !== expectedRevision) {
      throw new Error(
        `${platform} image revision label must be ${expectedRevision}; found ${actualRevision ?? "missing"}`,
      );
    }
  }

  return verified;
}

function verifyPublishedImage(image, tag, expectedRevision) {
  const index = JSON.parse(
    execFileSync(
      "docker",
      [
        "buildx",
        "imagetools",
        "inspect",
        `${image}:${tag}`,
        "--format",
        "{{json .Manifest}}",
      ],
      { encoding: "utf8" },
    ),
  );
  const descriptors = requiredDescriptors(index);
  const imageConfigs = Object.fromEntries(
    descriptors.map(({ digest }) => [
      digest,
      JSON.parse(
        execFileSync(
          "docker",
          [
            "buildx",
            "imagetools",
            "inspect",
            `${image}@${digest}`,
            "--format",
            "{{json .Image}}",
          ],
          { encoding: "utf8" },
        ),
      ),
    ]),
  );
  const verified = verifyImagePlatformManifest(
    index,
    imageConfigs,
    expectedRevision,
  );
  console.log(
    `Verified ${image}:${tag}: ${verified.map(({ platform }) => platform).join(", ")}`,
  );
}

if (resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  const [image, tag, expectedRevision, ...extra] = process.argv.slice(2);
  if (!image || !tag || !expectedRevision || extra.length > 0) {
    console.error(
      `Usage: node ${process.argv[1]} IMAGE_NAME TAG FULL_COMMIT_SHA`,
    );
    process.exitCode = 2;
  } else {
    try {
      verifyPublishedImage(image, tag, expectedRevision);
    } catch (error) {
      console.error(`Image platform verification failed: ${error.message}`);
      process.exitCode = 1;
    }
  }
}
