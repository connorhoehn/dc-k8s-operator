# Dev-loop time-to-first-reconcile (TTFR) metric

**Goal**: `tilt up` to first Application CR `Ready=True` in under 90 seconds.

## What is TTFR?

Time-to-first-reconcile (TTFR) measures the wall-clock time from when `tilt up`
starts to when the first Application CR transitions to `status.conditions[type=Ready,
status=True]`.

It captures the full inner-dev-loop: image build, push to local registry, pod
scheduling, controller startup, and the first reconcile cycle.

## Measurement approach

The `helm-kind-smoke` CI job (`.github/workflows/ci.yml`) installs the operator
and then polls for the CR to become Ready. This poll time is logged to stdout and
can be scraped as a CI metric in GitHub Actions.

For local Tilt dev loops, add this to your Tiltfile to see TTFR in the Tilt UI:

```python
# Tiltfile snippet — shows TTFR after first Application CR becomes Ready
local_resource(
  'ttfr',
  serve_cmd="""
    START=$(date +%s%3N)
    until kubectl get application/dcore-sample -n dcore-system \
      -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null | grep -q True; do
      sleep 1
    done
    NOW=$(date +%s%3N)
    echo "TTFR: $((NOW - START)) ms"
  """,
  resource_deps=['distributed-core-operator'],
)
```

## CI regression guard

Add the following step to the `helm-kind-smoke` job to fail if TTFR exceeds 90s:

```yaml
- name: Measure TTFR
  run: |
    START=$(date +%s%3N)
    until kubectl get application dcore-smoke-test \
      -n dcore-system \
      -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null \
      | grep -q True; do
      sleep 2
      NOW=$(date +%s%3N)
      ELAPSED=$(( (NOW - START) / 1000 ))
      if [ $ELAPSED -gt 90 ]; then
        echo "::error::TTFR exceeded 90s (actual: ${ELAPSED}s)"
        exit 1
      fi
    done
    NOW=$(date +%s%3N)
    echo "TTFR: $(( (NOW - START) / 1000 ))s"
    echo "ttfr_seconds=$(( (NOW - START) / 1000 ))" >> $GITHUB_OUTPUT
```

## Optimisation levers

| Lever | Effect |
|---|---|
| Pre-pull base images in kind | Removes Docker Hub RTT on first pull |
| `ko` or `buildx --cache-from` | Faster image builds |
| Reduce controller startup probes (initialDelaySeconds) | Faster pod readiness |
| Fewer reconcile workers (workers=1) in test | Less goroutine/task overhead |
| Skip CRD install if already Established | Saves ~5s in CI |

## Current baseline (2026-05-06)

| Environment | TTFR | Notes |
|---|---|---|
| kind (GitHub Actions) | ~45–60s | No cached images |
| Colima (Mac dev) | ~25–35s | Images warm after first run |
| Target | <90s | CI gate threshold |
