#!/usr/bin/env bash
# Package and push distributed-core Helm charts to GHCR as OCI artifacts.
#
# Usage:
#   ./scripts/helm-release.sh --version X.Y.Z [--registry ghcr.io/OWNER] [--dry-run]
#
# Prerequisites:
#   - helm v3.8+ (OCI support is GA)
#   - docker or GITHUB_TOKEN env var for registry login
#     (echo $GITHUB_TOKEN | helm registry login ghcr.io -u USERNAME --password-stdin)
#
# Publishes:
#   oci://REGISTRY/distributed-core-operator:X.Y.Z   (operator + CRDs combined)
#   oci://REGISTRY/distributed-core-dashboard:X.Y.Z  (control plane dashboard)
#   oci://REGISTRY/distributed-core-app:X.Y.Z        (spin-off app template)
#
# CRDs are embedded in distributed-core-operator. Install example:
#   helm install dcore-operator oci://REGISTRY/distributed-core-operator --version X.Y.Z
#   helm install dcore-dashboard oci://REGISTRY/distributed-core-dashboard --version X.Y.Z

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

# ---- defaults ---------------------------------------------------------------
VERSION=""
REGISTRY="ghcr.io/distributed-core"
DRY_RUN=false
SKIP_LOGIN=false
PACKAGE_DIR="$(mktemp -d)"
# -----------------------------------------------------------------------------

usage() {
  cat >&2 <<EOF
Usage: $0 --version X.Y.Z [options]

Options:
  --version        X.Y.Z   Chart version to package and push (required)
  --registry       URL      OCI registry prefix (default: ghcr.io/distributed-core)
  --dry-run                 Package charts but skip the push step
  --skip-login              Skip helm registry login (credentials already cached)
  -h, --help                Show this message
EOF
  exit 1
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)        VERSION="$2";        shift 2 ;;
    --registry)       REGISTRY="$2";       shift 2 ;;
    --dry-run)        DRY_RUN=true;        shift ;;
    --skip-login)     SKIP_LOGIN=true;     shift ;;
    -h|--help)        usage ;;
    *) echo "Unknown argument: $1" >&2; usage ;;
  esac
done

[[ -z "$VERSION" ]] && { echo "ERROR: --version is required" >&2; usage; }

SEMVER_RE='^[0-9]+\.[0-9]+\.[0-9]+$'
if ! [[ "$VERSION" =~ $SEMVER_RE ]]; then
  echo "ERROR: --version must be X.Y.Z, got: $VERSION" >&2
  exit 1
fi

# Strip trailing slash from registry
REGISTRY="${REGISTRY%/}"

# ---- charts to publish (in order) -------------------------------------------
CHARTS=(
  "distributed-core-operator"   # operator binary + embedded CRDs
  "distributed-core-dashboard"  # control plane dashboard
  "distributed-core-app"        # spin-off consumer app template
)

# ---- registry login ---------------------------------------------------------
login_registry() {
  local registry_host
  registry_host="$(echo "$REGISTRY" | cut -d/ -f1)"

  if [[ -z "${GITHUB_TOKEN:-}" ]]; then
    echo "INFO: GITHUB_TOKEN not set — attempting cached credentials for $registry_host"
    return 0
  fi

  echo "Logging in to $registry_host ..."
  echo "$GITHUB_TOKEN" | helm registry login "$registry_host" \
    --username "${GITHUB_ACTOR:-$(git config user.email)}" \
    --password-stdin
}

# ---- package chart ----------------------------------------------------------
package_chart() {
  local chart="$1"
  local chart_dir="$REPO_ROOT/helm/$chart"

  if [[ ! -d "$chart_dir" ]]; then
    echo "ERROR: chart directory not found: $chart_dir" >&2
    exit 1
  fi

  echo "Packaging $chart ..."
  helm package "$chart_dir" \
    --version "$VERSION" \
    --destination "$PACKAGE_DIR"
}

# ---- push chart -------------------------------------------------------------
push_chart() {
  local chart="$1"
  local tarball
  tarball="$(ls "$PACKAGE_DIR/$chart-"*.tgz 2>/dev/null | head -1)"

  if [[ -z "$tarball" ]]; then
    echo "ERROR: packaged tarball not found for $chart in $PACKAGE_DIR" >&2
    exit 1
  fi

  local dest="oci://$REGISTRY"
  echo "Pushing $tarball → $dest ..."
  if [[ "$DRY_RUN" == true ]]; then
    echo "  [dry-run] helm push $tarball $dest"
  else
    helm push "$tarball" "$dest"
  fi
}

# ---- summary ----------------------------------------------------------------
print_summary() {
  echo ""
  echo "Charts packaged:"
  ls -1 "$PACKAGE_DIR"/*.tgz | while read -r f; do
    echo "  $(basename "$f")"
  done

  if [[ "$DRY_RUN" == false ]]; then
    echo ""
    echo "Published to $REGISTRY:"
    for chart in "${CHARTS[@]}"; do
      echo "  oci://$REGISTRY/$chart:$VERSION"
    done
    echo ""
    echo "Install example:"
    echo "  # Operator (includes CRDs)"
    echo "  helm install dcore-operator oci://$REGISTRY/distributed-core-operator --version $VERSION"
    echo ""
    echo "  # Dashboard (optional)"
    echo "  helm install dcore-dashboard oci://$REGISTRY/distributed-core-dashboard --version $VERSION"
    echo ""
    echo "  # Disable CRD install if managing CRDs out-of-band:"
    echo "  helm install dcore-operator oci://$REGISTRY/distributed-core-operator --version $VERSION \\"
    echo "    --set crds.install=false"
  fi
}

# ---- cleanup on exit --------------------------------------------------------
cleanup() {
  rm -rf "$PACKAGE_DIR"
}
trap cleanup EXIT

# ---- main -------------------------------------------------------------------
echo "distributed-core helm-release v$VERSION → $REGISTRY"
echo "Package dir: $PACKAGE_DIR"
[[ "$DRY_RUN" == true ]] && echo "  (dry-run: charts will be packaged but not pushed)"
echo ""

if [[ "$SKIP_LOGIN" == false ]]; then
  login_registry
fi

for chart in "${CHARTS[@]}"; do
  package_chart "$chart"
done

if [[ "$DRY_RUN" == false ]]; then
  for chart in "${CHARTS[@]}"; do
    push_chart "$chart"
  done
fi

print_summary

echo ""
echo "Done."
