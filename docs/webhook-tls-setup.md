# Validating Webhook TLS Setup

The feature CRD validating admission webhook (shipped in dc-k8s-operator) requires TLS for K8s to trust it. The `ValidatingWebhookConfiguration` must carry a `caBundle` that matches the certificate the operator is serving.

## Three approaches

### A. cert-manager (recommended)

```bash
# 1. Install cert-manager (once per cluster)
kubectl apply -f https://github.com/cert-manager/cert-manager/releases/latest/download/cert-manager.yaml

# Wait until cert-manager pods are ready
kubectl rollout status deployment cert-manager -n cert-manager

# 2. Enable webhook + cert-manager in helm values
helm upgrade dcore-operator ./helm/distributed-core-operator \
  --set featureWebhook.enabled=true \
  --set featureWebhook.certManager.enabled=true
```

cert-manager auto-provisions a self-signed `Certificate` for the operator Service DNS names and injects the `caBundle` via the `cert-manager.io/inject-ca-from` annotation on the `ValidatingWebhookConfiguration`. No manual cert handling needed.

To use your own CA instead of self-signed:

```bash
helm upgrade dcore-operator ./helm/distributed-core-operator \
  --set featureWebhook.enabled=true \
  --set featureWebhook.certManager.enabled=true \
  --set featureWebhook.certManager.issuerName=my-ca-issuer \
  --set featureWebhook.certManager.issuerKind=ClusterIssuer
```

### B. Manual cert (simple, no cert-manager)

```bash
# Generate self-signed cert valid for the operator's service DNS
NAMESPACE=distributed-core
SVC=dcore-operator  # must match your Helm release fullname

openssl req -x509 -nodes -newkey rsa:2048 -days 365 \
  -keyout /tmp/webhook.key -out /tmp/webhook.crt \
  -subj "/CN=${SVC}.${NAMESPACE}.svc" \
  -addext "subjectAltName=DNS:${SVC}.${NAMESPACE}.svc,DNS:${SVC}.${NAMESPACE}.svc.cluster.local"

# Create the TLS secret (name must match <fullname>-webhook-tls)
kubectl create secret tls ${SVC}-webhook-tls \
  --cert=/tmp/webhook.crt --key=/tmp/webhook.key -n ${NAMESPACE}

# Encode caBundle (DER-encoded CA — for a self-signed cert, the cert itself is the CA)
CA_BUNDLE=$(base64 -i /tmp/webhook.crt | tr -d '\n')

helm upgrade dcore-operator ./helm/distributed-core-operator \
  --set featureWebhook.enabled=true \
  --set featureWebhook.caBundle="${CA_BUNDLE}"
```

### C. Production CA (your org's issuer)

If you have a corporate CA or Let's Encrypt internally:

1. Create an `Issuer` or `ClusterIssuer` in your cluster pointing to the CA.
2. Set `certManager.issuerName` and `certManager.issuerKind` to match.
3. cert-manager will provision and rotate the cert automatically.

```bash
helm upgrade dcore-operator ./helm/distributed-core-operator \
  --set featureWebhook.enabled=true \
  --set featureWebhook.certManager.enabled=true \
  --set featureWebhook.certManager.issuerName=corp-internal-ca \
  --set featureWebhook.certManager.issuerKind=ClusterIssuer
```

## Verifying

Try applying a CR with an unknown eventBundle — the webhook should reject it before the CR is created:

```bash
kubectl apply -f - <<EOF
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: ChatRoom
metadata:
  name: bad
  namespace: default
spec:
  channel: chat:bad
  eventBundle: nonexistent@1.0.0
  permissions:
    publishers: [role:member]
    subscribers: [role:member]
EOF
# Expected: Error from server: admission webhook "validate.platform.connorhoehn.dev"
# denied the request: BundleNotFound: nonexistent@1.0.0
```

If the webhook is wired correctly, the `kubectl apply` returns an error and no CR is written to etcd.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `x509: certificate signed by unknown authority` | `caBundle` doesn't match the serving cert | Re-encode the correct CA cert and update the helm value |
| Webhook returns 500 | Operator pod error | `kubectl logs -n <ns> deploy/dcore-operator` |
| All applies fail with timeout | Operator pod unreachable on port 9443 | Check NetworkPolicy + Service port config |
| Want to test without TLS | Development only | Set `failurePolicy: Ignore` via a custom values override |

> Note: cert-manager's `caBundle` injection is triggered by the `cert-manager.io/inject-ca-from: <namespace>/<cert-name>` annotation on the `ValidatingWebhookConfiguration`. When this annotation is present, cert-manager owns the `caBundle` field — do not set `featureWebhook.caBundle` manually when `certManager.enabled=true`.
