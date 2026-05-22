// src/featurecontroller/common/finalizers.ts
//
// Finalizer name constant shared by all Phase-1/2 feature CRD reconcilers.
// Mirrors the pattern in src/controlplane/k8s/operator/Finalizers.ts but
// scoped to the platform.connorhoehn.dev API group.

export const FEATURE_FINALIZER = 'platform.connorhoehn.dev/feature-cleanup';
