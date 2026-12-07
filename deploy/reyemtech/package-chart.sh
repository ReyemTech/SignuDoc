#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 4 || $# -gt 6 || ! $1 =~ ^[0-9a-f]{40}$ ]]; then
  echo "Usage: $0 COMMIT_SHA branch|tag REF_NAME OUTPUT_DIRECTORY [stable|snapshot|rt] [PACKAGE_VERSION]" >&2
  exit 1
fi

commit=$1
ref_type=$2
ref_name=$3
output_directory=$4
package_mode=${5:-auto}
package_version=${6:-}
chart=charts/signudoc
chart_version=$(yq -er '.version' "$chart/Chart.yaml")
chart_app_version=$(yq -er '.appVersion' "$chart/Chart.yaml")
app_version=$(jq -er '.version' package.json)
stable_version='^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'

if [[ ! $chart_version =~ $stable_version ]]; then
  echo "The chart version must be a stable SemVer base." >&2
  exit 1
fi

if [[ $chart_version != "$app_version" || $chart_app_version != "$app_version" ]]; then
  echo "The chart version and appVersion must match package.json version." >&2
  exit 1
fi

case "$ref_type" in
  branch)
    case "$package_mode" in
      auto|snapshot)
        version="$chart_version-sha-$commit"
        if [[ -n $package_version && $package_version != "$version" ]]; then
          echo "Snapshot version must be $version." >&2
          exit 1
        fi
        ;;
      stable)
        if [[ $ref_name != main ]]; then
          echo "Stable chart packaging is allowed only from main or a version tag." >&2
          exit 1
        fi
        version=$chart_version
        if [[ -n $package_version && $package_version != "$version" ]]; then
          echo "Stable chart version must be $version." >&2
          exit 1
        fi
        ;;
      rt)
        if [[ $ref_name != main || ! $package_version =~ ^[0-9]+\.[0-9]+\.[1-9][0-9]*-rt\.[1-9][0-9]*$ ]]; then
          echo "RT packaging requires main and a version such as 0.9.3-rt.42." >&2
          exit 1
        fi
        IFS=. read -r major minor patch_version <<< "$app_version"
        expected_prefix="$major.$minor.$((patch_version + 1))-rt."
        if [[ $package_version != "$expected_prefix"* ]]; then
          echo "RT chart version must use the next patch after appVersion $app_version." >&2
          exit 1
        fi
        version=$package_version
        ;;
      *) echo "Unsupported package mode: $package_mode" >&2; exit 1 ;;
    esac
    ;;
  tag)
    case "$package_mode" in
      auto|stable)
        if [[ $ref_name != "v$app_version" || ! $app_version =~ $stable_version ]]; then
          echo "Release tag must match the stable app version (v$app_version)." >&2
          exit 1
        fi
        version="$chart_version"
        if [[ -n $package_version && $package_version != "$version" ]]; then
          echo "Stable chart version must be $version." >&2
          exit 1
        fi
        ;;
      rt)
        version=${ref_name#v}
        if [[ $ref_name != "v$package_version" || ! $package_version =~ ^[0-9]+\.[0-9]+\.[1-9][0-9]*-rt\.[1-9][0-9]*$ ]]; then
          echo "RT release tag and chart version must match." >&2
          exit 1
        fi
        IFS=. read -r major minor patch_version <<< "$app_version"
        expected_prefix="$major.$minor.$((patch_version + 1))-rt."
        if [[ $version != "$expected_prefix"* ]]; then
          echo "RT chart version must use the next patch after appVersion $app_version." >&2
          exit 1
        fi
        ;;
      *) echo "Unsupported package mode: $package_mode" >&2; exit 1 ;;
    esac
    ;;
  *)
    echo "Unsupported ref type: $ref_type" >&2
    exit 1
    ;;
esac

work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cp -R "$chart" "$work/signudoc"
export SIGNUDOC_COMMIT="$commit"
SIGNUDOC_CHART_PRERELEASE=false
if [[ $version != "$chart_version" ]]; then
  SIGNUDOC_CHART_PRERELEASE=true
fi
export SIGNUDOC_CHART_PRERELEASE
yq -i '
  .image.repository = "ghcr.io/reyemtech/signudoc" |
  .image.tag = strenv(SIGNUDOC_COMMIT) |
  .migration.image.repository = "ghcr.io/reyemtech/signudoc-migrate" |
  .migration.image.tag = strenv(SIGNUDOC_COMMIT)
' "$work/signudoc/values.yaml"
# Share ownership with the fork and mark versioned prerelease packages.
yq -i '
  .sources = ["https://github.com/ReyemTech/SignuDoc"] |
  .annotations."org.opencontainers.image.source" = "https://github.com/ReyemTech/SignuDoc" |
  .annotations."artifacthub.io/prerelease" = strenv(SIGNUDOC_CHART_PRERELEASE)
' "$work/signudoc/Chart.yaml"

mkdir -p "$output_directory"
helm package "$work/signudoc" --version "$version" --destination "$output_directory" >&2
printf '%s\n' "$version"
