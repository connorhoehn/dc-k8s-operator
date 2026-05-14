# Dockerfile Hardening: Distroless and Non-Root

This document covers the recommended hardening path for distributed-core's container images, with specific guidance for the operator and dashboard Dockerfiles.

## Current baseline

Both `Dockerfile.operator` and `Dockerfile.dashboard` already use:
- Multi-stage builds (builder + runtime) — no compiler/devDeps in the shipped image
- Non-root user (`USER dcore` / `USER node`, uid 1000)
- No `--privileged` or host-path mounts in the Helm templates

The remaining attack surface is the Alpine runtime layer: it ships a shell (`/bin/sh`), package manager, and other utilities that are never used in production.

## Recommended: switch to distroless for the runtime stage

Replace `FROM node:20-alpine AS runtime` with the Google distroless Node image:

```dockerfile
# Before (alpine runtime — has shell, package manager)
FROM node:20-alpine AS runtime

# After (distroless — no shell, no package manager, minimal attack surface)
FROM gcr.io/distroless/nodejs20-debian12 AS runtime
```

### Why `gcr.io/distroless/nodejs20-debian12`

| Concern | Alpine | Distroless |
|---------|--------|------------|
| Shell available | Yes (`/bin/sh`) | No |
| Package manager | `apk` | None |
| CVE surface | Moderate (musl libc, busybox) | Minimal (glibc + Node runtime only) |
| `kubectl exec` shell access | Possible | Not possible |
| Image size | ~50 MB | ~70 MB (larger glibc vs musl) |
| CIS Benchmark | Partially compliant | Fully compliant for container isolation |

The distroless image runs as uid 65532 (`nonroot`) by default — no `adduser` step needed.

### Updated Dockerfile.operator runtime stage

```dockerfile
# ── Stage 2: runtime ─────────────────────────────────────────────────────────
FROM gcr.io/distroless/nodejs20-debian12 AS runtime

# OCI labels (populated by CI via --build-arg)
ARG BUILD_DATE
ARG GIT_COMMIT
LABEL org.opencontainers.image.title="distributed-core-operator"
LABEL org.opencontainers.image.description="Kubernetes operator for distributed-core CRD controllers"
LABEL org.opencontainers.image.created="${BUILD_DATE}"
LABEL org.opencontainers.image.revision="${GIT_COMMIT}"
LABEL org.opencontainers.image.source="https://github.com/distributed-core/distributed-core"

WORKDIR /app

COPY --from=builder /build/dist ./dist
COPY --from=builder /build/node_modules ./node_modules
COPY --from=builder /build/package.json ./

# distroless default user is nonroot (65532) — no USER directive needed.
# Match in Helm: securityContext.runAsUser: 65532

EXPOSE 8081 8082

# Note: HEALTHCHECK is ignored in distroless — use Kubernetes liveness/readiness
# probes in the Helm deployment template instead.

CMD ["dist/cli/index.js", "operator"]
```

> **Note**: distroless images use the Node binary as `ENTRYPOINT`, so `CMD` receives the script path directly — not `["node", "dist/..."]`.

### Native module caveat

`lz4` and `zstd-codec` are native `.node` modules compiled against the builder's glibc/musl. When switching from Alpine (musl) to distroless-debian (glibc):

1. The builder stage must also switch to a Debian-based image for the compile step:
   ```dockerfile
   FROM node:20-bookworm-slim AS builder  # glibc — matches distroless-debian runtime
   ```
2. Re-run `npm ci` in the builder; the `.node` binaries will be re-linked against glibc.
3. The resulting binaries are safe to `COPY --from=builder` into the distroless runtime.

If you stay on Alpine for the builder and distroless-debian for the runtime, the musl-compiled `.node` files will crash at startup with `Error: /lib/x86_64-linux-gnu/libc.so.6: version GLIBC_2.28 not found`. Use matching libc families.

## Helm security context alignment

Once the Dockerfile uses distroless (uid 65532):

```yaml
# helm/distributed-core-operator/templates/deployment.yaml
securityContext:
  runAsNonRoot: true
  runAsUser: 65532
  runAsGroup: 65532
  allowPrivilegeEscalation: false
  readOnlyRootFilesystem: true
  seccompProfile:
    type: RuntimeDefault
  capabilities:
    drop:
      - ALL
```

`readOnlyRootFilesystem: true` is safe with distroless because the operator writes nothing to the container filesystem — all state is in etcd via the apiserver.

## Debugging distroless containers

Distroless has no shell, so `kubectl exec -it ... -- /bin/sh` fails. Use ephemeral debug containers instead:

```bash
kubectl debug -it -n distributed-core \
  deploy/distributed-core-operator \
  --image=gcr.io/distroless/nodejs20-debian12:debug \
  --target=operator
# The :debug tag ships busybox — only available for temporary debug sessions.
```

Or use a separate debug sidecar in your local Tilt dev overlay — do not ship it to production.
