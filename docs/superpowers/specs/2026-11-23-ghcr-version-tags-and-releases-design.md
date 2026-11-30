# Versioned GitHub Releases and GHCR packages

## Intent

Make each SignuDoc application release visible and deployable from the ReyemTech fork. Argo CD tracks fork RT prerelease chart versions and stable Helm chart versions with `targetRevision: "0.*-0"`; Docker consumers can use an immutable commit tag, RT version, or `latest`.

## Goals

- Keep `package.json.version` and chart `appVersion` aligned with the upstream app version.
- Give every successful `main` build a unique fork RT version, e.g. app version 0.9.2 publishes chart version 0.9.3-rt.142.
- Publish app and migration images with immutable commit-SHA tags, an RT version tag, and a moving `latest` tag on successful `main` builds.
- Publish Helm charts with the RT version in `Chart.yaml.version` and upstream app version in `Chart.yaml.appVersion`.
- Add a GHCR `latest` OCI alias for the chart for registry discoverability. The alias is not a Helm/Argo version; Helm requires the chart's actual SemVer tag.
- Keep the existing release-update PR as the place where incoming upstream version changes update package and chart metadata. No Release Please or commit-message version inference.

## Non-goals

- Change application runtime or deployment values.
- Automatically apply releases to Kubernetes; Argo CD remains manually synced.
- Re-tag an existing SemVer image/chart release to different content.

## Approaches

1. **Use the fork's workflow run number (selected):** each main-branch publishing run creates a unique RT tag/release and publishes images and chart under the same RT version. The upstream app version remains sourced from `package.json`.
2. **Infer versions from conventional commits:** adds semantic-release and a commit-message policy, with more moving parts and a different version source.
3. **Create releases manually:** keeps automation smaller but repeats the missing-tag/release problem.

## Release behavior

- Every successful `main` package build updates the app and migration image `latest` tags and keeps the commit-SHA tags. Historical tag builds never move `latest` backward.
- Each successful main build creates `v<next-patch>-rt.<run-number>`, publishes both images and the chart under that version, and updates `latest` aliases.
- A tag-triggered retry reuses its encoded RT version and does not move `latest`; manual branch builds remain SHA-suffixed snapshots.
- Synchronize `charts/signudoc/Chart.yaml` `version` and `appVersion` to the upstream package version in the generated update PR. Packaging overrides chart `version` to the RT version. Argo uses `0.*-0`, not the mutable `latest` alias.

## Acceptance

- A main build at app version 0.9.2 with run number 142 creates `v0.9.3-rt.142` and a prerelease GitHub Release.
- App and migration packages expose commit SHA, RT-version, and latest tags; the chart package uses RT `version` and app `appVersion`.
- Re-running publication preserves immutable tag contents and advances no aliases from historical tags.
- Workflow tests cover RT version planning, run-number uniqueness, retries, latest, and chart metadata/tag generation.
