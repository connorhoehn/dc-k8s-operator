#!/usr/bin/env bash
# scripts/test-integration-kind.sh
#
# Spin up a throwaway kind cluster, install the feature CRDs
# (RealtimeChannel, ChatRoom, PresenceGroup), run the featurecontroller
# integration tests against all three suites, then tear down.
#
# Requirements:
#   - Docker (running)
#   - kind  (brew install kind  /  go install sigs.k8s.io/kind@latest)
#   - kubectl
#   - node >= 20

set -euo pipefail

CLUSTER="dc-operator-test-${RANDOM}"
KUBECONFIG_FILE="/tmp/kubeconfig-${CLUSTER}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

echo "[kind] Creating cluster: ${CLUSTER}"
kind create cluster --name "${CLUSTER}" --kubeconfig "${KUBECONFIG_FILE}"

cleanup() {
  echo "[kind] Deleting cluster: ${CLUSTER}"
  kind delete cluster --name "${CLUSTER}" || true
  rm -f "${KUBECONFIG_FILE}"
}
trap cleanup EXIT

# ── Install CRDs ──────────────────────────────────────────────────────────────

echo "[crd] Installing RealtimeChannel CRD"
kubectl apply \
  -f "${REPO_ROOT}/crds/realtimechannel/schema.yaml" \
  --kubeconfig "${KUBECONFIG_FILE}"

kubectl wait crd realtimechannels.platform.connorhoehn.dev \
  --for=condition=Established \
  --timeout=60s \
  --kubeconfig "${KUBECONFIG_FILE}"

# Phase 1+2 CRDs (ChatRoom, PresenceGroup) and Phase 3 CRDs (CollaborativeDocument,
# AgenticPipeline, VideoHangout, FileUploadEndpoint) are installed by their e2e
# beforeAll hooks (the helm templates contain Helm conditionals so we inline them there).
# The wait crd calls inside each test's beforeAll are authoritative; the
# cluster just needs to be up and kubeconfig exported, which we do below.

# ── Run tests ─────────────────────────────────────────────────────────────────

echo "[test] Running featurecontroller integration tests (Phase 1+2: RealtimeChannel + ChatRoom + PresenceGroup; Phase 3: CollaborativeDocument + AgenticPipeline + VideoHangout + FileUploadEndpoint)"
export KUBECONFIG="${KUBECONFIG_FILE}"
export CI_HAS_KIND=true

NODE_OPTIONS="--max-old-space-size=2048" \
  npx jest test/integration/featurecontroller \
  --maxWorkers=1 \
  --bail=1 \
  --testTimeout=120000 \
  --forceExit

echo "[done] Integration tests passed."
