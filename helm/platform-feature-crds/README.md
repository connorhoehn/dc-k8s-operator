# platform-feature-crds

Helm chart that installs the `platform.connorhoehn.dev/v1alpha1` Feature CRDs
reconciled by the `distributed-core-operator`.

## CRD status

| CRD | Kind | Status | Phase |
|-----|------|--------|-------|
| `realtimechannels` | RealtimeChannel | **Implemented** | Phase 1 |
| `chatrooms` | ChatRoom | **Implemented** | Phase 2 |
| `presencegroups` | PresenceGroup | **Implemented** | Phase 2 |
| `collaborativedocuments` | CollaborativeDocument | Placeholder | — |
| `agenticpipelines` | AgenticPipeline | Placeholder | — |
| `videohangouts` | VideoHangout | Placeholder | — |
| `fileuploadendpoints` | FileUploadEndpoint | Placeholder | — |

Placeholder templates are empty and gate-zero — they produce no output until
`enabled: true` and a real schema is dropped in.

## Install

```bash
helm install platform-feature-crds ./helm/platform-feature-crds
```

Install with a specific namespace context (CRDs are cluster-scoped):

```bash
helm install platform-feature-crds ./helm/platform-feature-crds \
  --namespace platform-system --create-namespace
```

## Values reference

```yaml
crds:
  realtimechannel:
    enabled: true   # Phase 1 — base primitive
  chatroom:
    enabled: true   # Phase 2 — requires realtimechannel
  presencegroup:
    enabled: true   # Phase 2 — requires realtimechannel
  collaborativedocument:
    enabled: false  # placeholder
  agenticpipeline:
    enabled: false  # placeholder
  videohangout:
    enabled: false  # placeholder
  fileuploadendpoint:
    enabled: false  # placeholder
```

## Enabling a placeholder CRD when its implementation ships

1. Add the real schema to `crds/<kind>/` (sibling agent convention).
2. Replace the comment block in `templates/<kind>.yaml` with the CRD manifest,
   gated by the existing `{{- if .Values.crds.<kind>.enabled }}` guard.
3. Flip `enabled: false` → `enabled: true` in `values.yaml`.
4. Bump `Chart.yaml` version and run `helm lint` before releasing.

```bash
helm lint helm/platform-feature-crds
helm template helm/platform-feature-crds | kubectl apply --dry-run=client -f -
```

## RBAC

The operator's `ClusterRole` (in `helm/distributed-core-operator/templates/clusterrole.yaml`)
already includes watch/get/list/update/patch for all 7 CRD resources, plus
full create/delete for `realtimechannels` (needed because ChatRoom and
PresenceGroup create child RealtimeChannel CRs).  No RBAC changes are
required when enabling a placeholder CRD.
