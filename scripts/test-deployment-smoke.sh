#!/usr/bin/env bash
# scripts/test-deployment-smoke.sh
#
# Deployment smoke test — M4 sign-off gate.
#
# Spins up a throwaway kind cluster, installs the platform-feature-crds helm
# chart and the distributed-core-operator helm chart, then runs the
# full-stack-deploy integration suite.
#
# Requirements:
#   - Docker (running)
#   - kind   (brew install kind  /  go install sigs.k8s.io/kind@latest)
#   - kubectl
#   - helm   (brew install helm)
#   - node >= 20

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
CLUSTER="operator-deploy-smoke-${RANDOM}"
KUBECONFIG_FILE="/tmp/kubeconfig-${CLUSTER}"

echo "[smoke] Creating kind cluster: ${CLUSTER}"
kind create cluster --name "${CLUSTER}" --kubeconfig "${KUBECONFIG_FILE}"

cleanup() {
  echo "[smoke] Deleting cluster: ${CLUSTER}"
  kind delete cluster --name "${CLUSTER}" || true
  rm -f "${KUBECONFIG_FILE}"
}
trap cleanup EXIT

export KUBECONFIG="${KUBECONFIG_FILE}"

# ── Install CRDs via helm ─────────────────────────────────────────────────────

echo "[smoke] Installing platform-feature-crds chart"
helm install platform-feature-crds "${REPO_ROOT}/helm/platform-feature-crds"

# ── Install operator ──────────────────────────────────────────────────────────
# Uses local chart + a dev image tag.  The operator pod may fail to start if
# the image has not been built/pushed to the kind cluster, but CRD registration
# (which is what Test 1 validates) is performed by the CRD templates, not the
# operator pod itself.
#
# To load a locally-built image:
#   docker build -f Dockerfile.operator -t connorhoehn/dc-k8s-operator:dev .
#   kind load docker-image connorhoehn/dc-k8s-operator:dev --name "${CLUSTER}"

echo "[smoke] Installing distributed-core-operator chart"
helm install dcore-operator "${REPO_ROOT}/helm/distributed-core-operator" \
  --set image.repository=connorhoehn/dc-k8s-operator \
  --set image.tag=dev \
  --set fullnameOverride=dcore-operator \
  --set leaderElection.namespace=default \
  --set networkPolicy.enabled=false \
  --set monitoring.serviceMonitor.enabled=false

# ── Wait for operator Deployment (best-effort) ────────────────────────────────

echo "[smoke] Waiting for operator Deployment (120 s — may fail if image not loaded)"
kubectl wait --for=condition=available --timeout=120s deployment/dcore-operator \
  || echo "[smoke] WARNING: operator Deployment not ready — CR reconciliation tests will fail"

# ── Run the smoke suite ───────────────────────────────────────────────────────

echo "[smoke] Running deployment smoke tests"
export CI_HAS_KIND=true

NODE_OPTIONS="--max-old-space-size=2048" \
  npx jest test/integration/deployment \
  --maxWorkers=1 \
  --bail=1 \
  --testTimeout=180000 \
  --forceExit

echo "[smoke] All deployment smoke tests passed."
