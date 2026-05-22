#!/usr/bin/env bash
# Update version and appVersion fields across all distributed-core Helm charts.
#
# Usage:
#   ./scripts/bump-chart-version.sh --chart-version X.Y.Z [--app-version A.B.C]
#
# --chart-version   Semver applied to every chart's `version:` field.
# --app-version     Semver applied to `appVersion:` in operator, dashboard, and
#                   app charts. If omitted, appVersion fields are not touched.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

usage() {
  echo "Usage: $0 --chart-version X.Y.Z [--app-version A.B.C]" >&2
  exit 1
}

CHART_VERSION=""
APP_VERSION=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --chart-version) CHART_VERSION="$2"; shift 2 ;;
    --app-version)   APP_VERSION="$2";   shift 2 ;;
    -h|--help)       usage ;;
    *) echo "Unknown argument: $1" >&2; usage ;;
  esac
done

[[ -z "$CHART_VERSION" ]] && { echo "ERROR: --chart-version is required" >&2; usage; }

SEMVER_RE='^[0-9]+\.[0-9]+\.[0-9]+$'
if ! [[ "$CHART_VERSION" =~ $SEMVER_RE ]]; then
  echo "ERROR: --chart-version must be X.Y.Z, got: $CHART_VERSION" >&2
  exit 1
fi
if [[ -n "$APP_VERSION" ]] && ! [[ "$APP_VERSION" =~ $SEMVER_RE ]]; then
  echo "ERROR: --app-version must be X.Y.Z, got: $APP_VERSION" >&2
  exit 1
fi

# All charts managed by this repo.
ALL_CHARTS=(
  "distributed-core-operator"
  "distributed-core-dashboard"
  "distributed-core-app"
)

inplace_sed() {
  # BSD sed (macOS) requires an explicit backup suffix; use '' for no backup.
  sed -i '' "$@"
}

update_chart() {
  local chart="$1"
  local chart_yaml="$REPO_ROOT/helm/$chart/Chart.yaml"

  if [[ ! -f "$chart_yaml" ]]; then
    echo "  WARN: $chart_yaml not found — skipping" >&2
    return
  fi

  # Top-level `version:` field (unquoted in Chart.yaml spec)
  inplace_sed "s|^version: .*|version: $CHART_VERSION|" "$chart_yaml"

  # Top-level `appVersion:` field (quoted string)
  if [[ -n "$APP_VERSION" ]]; then
    inplace_sed "s|^appVersion: .*|appVersion: \"$APP_VERSION\"|" "$chart_yaml"
  fi

  echo "  $chart → version=$CHART_VERSION${APP_VERSION:+, appVersion=$APP_VERSION}"
}

echo "Bumping Helm chart versions: chart-version=$CHART_VERSION${APP_VERSION:+, app-version=$APP_VERSION}"

for chart in "${ALL_CHARTS[@]}"; do
  update_chart "$chart"
done

echo ""
echo "Done. Verify with: grep -r 'version:' helm/*/Chart.yaml"
