const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const fullCommit = /^[0-9a-f]{40}$/;

function assertPositiveRunNumber(runNumber) {
  if (!Number.isSafeInteger(runNumber) || runNumber < 1) {
    throw new Error(`run number must be a positive integer: ${runNumber}`);
  }
}

function nextPatchVersion(version) {
  const match = stableVersion.exec(version);
  if (!match) {
    throw new Error(`app version must be stable SemVer: ${version}`);
  }
  return `${match[1]}.${match[2]}.${BigInt(match[3]) + 1n}`;
}

export function rtReleaseTag(appVersion, runNumber) {
  assertPositiveRunNumber(runNumber);
  return `v${nextPatchVersion(appVersion)}-rt.${runNumber}`;
}

function releasePlan({
  releaseTag,
  releaseVersion,
  commit,
  versionTagExists,
  releaseExists,
  isPrerelease,
}) {
  if (releaseExists && !versionTagExists) {
    throw new Error(`GitHub Release ${releaseTag} exists without its Git tag`);
  }
  return {
    releaseTag,
    createTag: !versionTagExists,
    createRelease: !releaseExists,
    imageTags: [commit, releaseVersion],
    chartVersion: releaseVersion,
    chartLatestTag: null,
    isPrerelease,
  };
}

export function planPackageRelease({
  refType,
  refName,
  commit,
  appVersion,
  runNumber,
  versionTagExists,
  releaseExists,
}) {
  if (!stableVersion.test(appVersion)) {
    throw new Error(
      `package.json version must be stable SemVer: ${appVersion}`,
    );
  }
  if (!fullCommit.test(commit)) {
    throw new Error("commit must be a full commit SHA");
  }
  if (refType !== "branch" && refType !== "tag") {
    throw new Error(`unsupported ref type: ${refType}`);
  }

  if (refType === "tag") {
    if (refName === `v${appVersion}`) {
      return releasePlan({
        releaseTag: refName,
        releaseVersion: appVersion,
        commit,
        versionTagExists,
        releaseExists,
        isPrerelease: false,
      });
    }

    const rtPrefix = `v${nextPatchVersion(appVersion)}-rt.`;
    const rtNumber = refName.startsWith(rtPrefix)
      ? refName.slice(rtPrefix.length)
      : "";
    if (!/^[1-9]\d*$/.test(rtNumber)) {
      if (/-rt\./.test(refName)) {
        throw new Error(
          `tag ${refName} does not match the RT version for app ${appVersion}`,
        );
      }
      throw new Error(
        `tag ${refName} does not match package version ${appVersion}`,
      );
    }

    return releasePlan({
      releaseTag: refName,
      releaseVersion: refName.slice(1),
      commit,
      versionTagExists,
      releaseExists,
      isPrerelease: true,
    });
  }

  if (refName === "main") {
    const releaseTag = rtReleaseTag(appVersion, runNumber);
    const releaseVersion = releaseTag.slice(1);
    if (releaseExists && !versionTagExists) {
      throw new Error(
        `GitHub Release ${releaseTag} exists without its Git tag`,
      );
    }
    return {
      releaseTag,
      createTag: !versionTagExists,
      createRelease: !releaseExists,
      imageTags: [commit, releaseVersion, "latest"],
      chartVersion: releaseVersion,
      chartLatestTag: releaseVersion,
      isPrerelease: true,
    };
  }

  return {
    releaseTag: `v${appVersion}`,
    createTag: false,
    createRelease: false,
    imageTags: [commit],
    chartVersion: `${appVersion}-sha-${commit}`,
    chartLatestTag: null,
    isPrerelease: false,
  };
}
