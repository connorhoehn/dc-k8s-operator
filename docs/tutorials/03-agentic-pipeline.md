# Tutorial 03: Agentic Pipelines

In 15 minutes you will:

1. Reuse your kind cluster and operator from Tutorials 01+02
2. Declare an `AgenticPipeline` CR using OrgIQ's researcher workflow as the concrete example
3. Trigger the pipeline via webhook and via REST, and observe the run end-to-end
4. Resolve an approval gate and watch the final publish step fire
5. Verify durability — replay events from the message queue after a reconnect

---

> ## Implementation Status
>
> - **AgenticPipeline**: Shipped (operator Phase 4). All steps in this tutorial
>   work today.
> - The reconciler provisions audit DDB tables, validates step/edge graphs,
>   publishes the definition via `ControlPlaneChannel`, and manages a
>   `FEATURE_FINALIZER` for safe cascade deletes.
>
> See `src/featurecontroller/k8s/agenticpipeline/AgenticPipelineReconciler.ts`
> for the full reconcile loop and
> `crds/agenticpipeline/types.ts` for the complete spec schema.

---

## Prerequisites

| Tool | Minimum version | Install |
|------|-----------------|---------|
| Docker | 24+ | docker.com |
| kind | any | `brew install kind` |
| kubectl | 1.28+ | `brew install kubectl` |
| wscat | any | `npm install -g wscat` |
| Node | 20+ | `brew install node` |

You also need these sibling repos checked out side-by-side:

```
Projects/
  distributed-core/    # peer library — must be built first
  dc-k8s-operator/     # this repo
  websocket-gateway/   # gateway runtime
  platform-api/        # pipeline executor
```

- **Tutorials 01+02 completed.** Your kind cluster (`capability-platform-tutorial`)
  is up, the operator is running, and backing services (Redis + DDB-Local) are up.
- **platform-api running** — the pipeline executor that actually runs steps.
- Optional: `OPENAI_API_KEY` or `ANTHROPIC_API_KEY` for real LLM step execution.
  Without a key the pipeline will fail at the LLM step and produce a meaningful
  error in the run audit trail (the operator and gateway steps still work fully).

If you tore down your cluster since Tutorial 02, re-run Steps 1–4 from Tutorial 01
before continuing here.

---

## Step 1 — Start platform-api

In a new terminal, start the pipeline executor:

```bash
cd /path/to/platform-api
npm run dev
```

platform-api listens on port `3001` by default (`PORT` env var). With no JWT
required locally (`SKIP_AUTH` falls back to `true` in dev), all pipeline routes
accept requests without a Cognito token.

Expected log line:

```json
{"level":"info","msg":"platform-api listening","port":3001}
```

Verify it is up:

```bash
curl -s http://localhost:3001/health | python3 -m json.tool
# Expected: {"status":"ok","..."}
```

---

## Step 2 — Apply the AgenticPipeline CR

This CR is derived directly from OrgIQ's researcher pipeline
(`aws-agentcore/k8s/crds/researcher-pipeline.yaml`), adapted for the tutorial
with `webhook.site` as the publish destination so you don't need a real endpoint.

```bash
kubectl apply -f - <<'EOF'
apiVersion: platform.connorhoehn.dev/v1alpha1
kind: AgenticPipeline
metadata:
  name: researcher
  namespace: default
spec:
  name: researcher-workflow
  eventBundle: agentic-pipeline-signal@1.0.0
  definition:
    steps:
      - id: search
        type: tool-call
        config:
          tool: web-search
          query: '{{ trigger.payload.query }}'
        onFailure: retry
        maxAttempts: 3
      - id: summarize
        type: llm
        config:
          model: claude-haiku-4-5
          prompt: 'Summarize the following search results: {{ steps.search.result }}'
      - id: approval
        type: approval
        config:
          requiredRoles: [role:editor]
          timeoutMs: 86400000
      - id: publish
        type: webhook
        config:
          url: 'https://webhook.site/your-test-id'
          method: POST
          body: '{{ steps.summarize.result }}'
    edges:
      - { from: search, to: summarize }
      - { from: summarize, to: approval }
      - { from: approval, to: publish, condition: 'approved' }
  triggers:
    - type: manual
      config: {}
    - type: webhook
      config:
        path: researcher-trigger
  approvalPolicy:
    enabled: true
    requiredRoles: [role:editor]
    timeoutMs: 86400000
  audit:
    destination: ddb
    tableName: researcher-audit
EOF
```

Expected output:

```
agenticpipeline.platform.connorhoehn.dev/researcher created
```

> **webhook.site URL**: Navigate to https://webhook.site in a browser to get a
> unique test URL. Replace `your-test-id` in the CR spec's `publish` step URL
> with your personal UUID (e.g. `https://webhook.site/abc123-...`). Webhook.site
> shows every incoming POST in real time so you can verify the publish step fired.

---

## Step 3 — Watch the reconciler

```bash
kubectl get agenticpipeline researcher -w
```

You should see the phase transition through:

```
NAME         PHASE         AGE
researcher   Pending       0s
researcher   Provisioning  1s
researcher   Ready         8s
```

Inspect the full status:

```bash
kubectl describe agenticpipeline researcher
```

In the `Status` section, look for:

```
Phase:  Ready
Conditions:
  Type                    Status  Reason              Message
  Ready                   True    Reconciled          AgenticPipeline "researcher" provisioned and definition published
  BundleResolved          True    BundleResolved      Fingerprint: sha256:...
  DefinitionValid         True    Valid               Pipeline definition is valid
  AuditProvisioned        True    DdbTableReady       DDB audit table "researcher-audit" ready
  ControlPlanePublished   True    Published           Definition published to feature.agentic-pipeline.definitions
Resources:
  Schema Fingerprint:  sha256:...
  Audit Table:         researcher-audit
```

What happened:

1. The reconciler registered a `FEATURE_FINALIZER` on the CR.
2. It resolved `agentic-pipeline-signal@1.0.0` from event-catalog (fingerprinted).
3. It validated the step graph — all edge endpoints reference real step IDs,
   no duplicate IDs.
4. It called `InfraProvisioner.ensureDdbTable("researcher-audit")` to create the
   audit table in DDB Local.
5. It published the full pipeline definition to the `feature.agentic-pipeline.definitions`
   ControlPlane topic — platform-api receives this and loads it into
   `DefinitionsRepository` so subsequent triggers can resolve the definition
   without shipping it inline.

Operator log lines to look for:

```
Reconciling AgenticPipeline researcher
Published config to feature.agentic-pipeline.definitions
Status: Ready
```

---

## Step 4 — Trigger a run

Two paths: REST (authenticated-ish, uses `SKIP_AUTH=true` dev posture) and
public webhook.

### Option A — REST trigger via platform-api

```bash
curl -s -X POST http://localhost:3001/api/pipelines/researcher-workflow/runs \
  -H 'Content-Type: application/json' \
  -d '{"triggerPayload": {"query": "Latest news about Kubernetes operators"}}' \
  | python3 -m json.tool
```

Expected response (HTTP 202):

```json
{
  "runId": "run-abc123",
  "pipelineId": "researcher-workflow",
  "triggeredBy": { "userId": "dev-user", "triggerType": "manual" },
  "at": "2026-05-22T..."
}
```

Save the `runId` for later steps:

```bash
export RUN_ID=run-abc123   # replace with the actual runId from the response
```

### Option B — Public webhook trigger

The webhook endpoint is unauthenticated. The CR's `triggers[].config.path` value
(`researcher-trigger`) becomes the last path segment:

```bash
curl -s -X POST http://localhost:3001/hooks/pipeline/researcher-trigger \
  -H 'Content-Type: application/json' \
  -d '{"query": "Latest news about Kubernetes operators"}' \
  | python3 -m json.tool
```

Expected response (HTTP 202):

```json
{
  "accepted": true,
  "runId": "run-def456",
  "webhookPath": "researcher-trigger",
  "at": "2026-05-22T..."
}
```

```bash
export RUN_ID=run-def456   # replace with the actual runId
```

> **How platform-api resolves the webhook path**: When the CR is in `Ready` phase,
> the operator has published the pipeline definition (including
> `triggers[].config.path: researcher-trigger`) to platform-api's
> `DefinitionsRepository`. The webhook router calls
> `pipelineDefinitionsCache.getWebhookEntry("researcher-trigger")` — O(1) — to
> resolve `pipelineId = researcher-workflow` and then calls `bridge.trigger(...)`.

---

## Step 5 — Observe the run via gateway WS

Start the gateway if it isn't already running (see Tutorial 01 Step 7):

```bash
cd /path/to/websocket-gateway
npm run dev:gw
```

Subscribe to run events with `wscat`:

```bash
# AUTH_TOKEN is not required when SKIP_AUTH=true (gateway dev mode)
wscat -c "ws://localhost:8080/" \
  --execute '{"service":"pipeline","action":"subscribe","channel":"pipeline:run:'$RUN_ID'"}'
```

You should immediately receive a `subscribed` confirmation:

```json
{"type":"pipeline","action":"subscribed","channel":"pipeline:run:run-abc123","timestamp":"..."}
```

Then watch events stream in as the run progresses:

```json
{"type":"pipeline:event","eventType":"pipeline.run.started","channel":"pipeline:run:run-abc123","payload":{"runId":"run-abc123","pipelineId":"researcher-workflow",...}}
{"type":"pipeline:event","eventType":"step.started","channel":"pipeline:run:run-abc123","payload":{"stepId":"search","runId":"run-abc123",...}}
{"type":"pipeline:event","eventType":"step.completed","channel":"pipeline:run:run-abc123","payload":{"stepId":"search","runId":"run-abc123","output":{...}}}
{"type":"pipeline:event","eventType":"step.started","channel":"pipeline:run:run-abc123","payload":{"stepId":"summarize",...}}
```

Subscribe to the global approvals channel to catch the approval gate event:

```bash
wscat -c "ws://localhost:8080/" \
  --execute '{"service":"pipeline","action":"subscribe","channel":"pipeline:approvals"}'
```

When the `summarize` step completes and execution reaches the `approval` step:

```json
{"type":"pipeline:event","eventType":"approval.requested","channel":"pipeline:approvals","payload":{"runId":"run-abc123","stepId":"approval","requiredRoles":["role:editor"],...}}
```

---

## Step 6 — Check run status via REST

Poll the run snapshot while the pipeline runs:

```bash
curl -s http://localhost:3001/api/pipelines/researcher-workflow/runs/$RUN_ID \
  | python3 -m json.tool
```

Expected shape:

```json
{
  "runId": "run-abc123",
  "pipelineId": "researcher-workflow",
  "status": "waiting_approval",
  "steps": {
    "search":    { "status": "completed", "output": { "results": [...] } },
    "summarize": { "status": "completed", "output": { "summary": "..." } },
    "approval":  { "status": "waiting_approval" },
    "publish":   { "status": "pending" }
  }
}
```

---

## Step 7 — Resolve the approval

The approval step is waiting for a decision from a `role:editor` member. In dev
(`SKIP_AUTH=true`) the role check is bypassed so any caller can resolve it.

```bash
curl -s -X POST http://localhost:3001/api/pipelines/$RUN_ID/approvals \
  -H 'Content-Type: application/json' \
  -d '{
    "stepId": "approval",
    "decision": "approve",
    "comment": "Looks good — publishing"
  }'
# HTTP 204 No Content on success
```

To reject instead (the `publish` step will be skipped via the `condition: approved` edge):

```bash
curl -s -X POST http://localhost:3001/api/pipelines/$RUN_ID/approvals \
  -H 'Content-Type: application/json' \
  -d '{
    "stepId": "approval",
    "decision": "reject",
    "comment": "Not ready"
  }'
```

After approval, watch the WS stream continue:

```json
{"type":"pipeline:event","eventType":"approval.resolved","payload":{"stepId":"approval","decision":"approve","resolvedBy":"dev-user",...}}
{"type":"pipeline:event","eventType":"step.started","payload":{"stepId":"publish",...}}
{"type":"pipeline:event","eventType":"step.completed","payload":{"stepId":"publish",...}}
{"type":"pipeline:event","eventType":"pipeline.run.completed","payload":{"runId":"run-abc123","status":"completed",...}}
```

Check webhook.site in your browser — you should see the POST from the `publish`
step with the summarized content as the request body.

---

## Step 8 — Query the pending-approval queue (bonus)

Before resolving (or to inspect a second paused run), you can list all pending
approvals:

```bash
curl -s http://localhost:3001/api/pipelines/approvals \
  | python3 -m json.tool
```

Expected shape:

```json
{
  "approvals": [
    {
      "runId": "run-abc123",
      "stepId": "approval",
      "approvers": [{"type": "role", "value": "role:editor"}],
      "requestedAt": "2026-05-22T...",
      "runContext": { "query": "Latest news about Kubernetes operators" },
      "runSteps": {
        "summarize": { "output": { "summary": "..." } }
      }
    }
  ]
}
```

The `runSteps.summarize.output` field is injected by the platform-api enrichment
pass so the approval UI can show reviewers what they are approving without a
separate round trip.

---

## Step 9 — Verify audit durability

The `researcher-audit` DDB table accumulates one row per run step event:

```bash
aws dynamodb scan \
  --table-name researcher-audit \
  --endpoint-url http://localhost:8000 \
  --region us-east-1 \
  --no-sign-request \
  --query 'Items[*].{runId:runId.S,stepId:stepId.S}' \
  | python3 -m json.tool
```

Expected rows: one for each step transition (started, completed, approval events).

---

## Step 10 — Verify durability after reconnect

Kill the gateway (Ctrl-C in the gateway terminal) and restart it:

```bash
npm run dev:gw
```

Reconnect and subscribe to the same run channel:

```bash
wscat -c "ws://localhost:8080/" \
  --execute '{"service":"pipeline","action":"subscribe","channel":"pipeline:run:'$RUN_ID'"}'
```

Then poll the run status REST endpoint — historical runs come from the durable
`getStoredRun` fallback (backed by the bridge's `listRuns` / DDB), not from the
evicted in-memory snapshot:

```bash
curl -s http://localhost:3001/api/pipelines/researcher-workflow/runs/$RUN_ID \
  | python3 -m json.tool
```

The run status and step outputs survive a gateway restart because platform-api's
PipelineModule persists completed runs to DDB independently of the WS connection.

> **MESSAGE_QUEUE_URL**: When `MESSAGE_QUEUE_URL` is set in the gateway
> environment, the gateway subscribes to the message-queue relay and replays
> buffered events to reconnecting clients. In the default dev setup (no MQ URL),
> only runs still in the live bridge snapshot are available for WS event replay —
> historical run events require the REST poll above.

---

## Step 11 — Clean up

Delete the CR:

```bash
kubectl delete agenticpipeline researcher
```

What happens during deletion:

1. The reconciler's `handleDeletion` fires (because `FEATURE_FINALIZER` is present).
2. It calls `ControlPlaneClient.unpublish("AgenticPipeline/default/researcher")` —
   platform-api's subscription deregisters the pipeline definition.
3. Because `spec.persistence.retainOnDelete` defaults to `true`, the
   `researcher-audit` DDB table is **preserved**. To delete it, add
   `persistence.retainOnDelete: false` to the spec before deletion, or delete the
   table manually:
   ```bash
   aws dynamodb delete-table \
     --table-name researcher-audit \
     --endpoint-url http://localhost:8000 \
     --region us-east-1 \
     --no-sign-request
   ```
4. The finalizer is removed and the CR is garbage-collected.

Verify the CR is gone:

```bash
kubectl get agenticpipeline -n default
# No resources found
```

If you want to tear down everything:

```bash
kind delete cluster --name capability-platform-tutorial
cd /path/to/websocket-gateway
docker compose -f docker-compose.local.yml down
```

---

## Troubleshooting

### AgenticPipeline stuck in `Pending`

The informer has not delivered the watch event yet. Wait 5 seconds and re-check.
If still stuck:

```bash
kubectl describe agenticpipeline researcher   # check Events section
```

Common causes:

- CRD not installed: `kubectl get crd agenticpipelines.platform.connorhoehn.dev`
  — if missing, re-run the `helm install platform-feature-crds` command from
  Tutorial 01 Step 3.
- Operator not running as leader: confirm you see
  `[Manager] leader acquired — starting informers` in the operator terminal.

### AgenticPipeline reaches `Failed` with reason `BundleNotFound`

The operator could not resolve `agentic-pipeline-signal@1.0.0` from event-catalog.

Options:

1. Start event-catalog locally and set `EVENT_CATALOG_URL` to point at it.
2. Use a bundle name your running event-catalog instance knows.
3. Change `spec.eventBundle` to a bundle that exists in your catalog (e.g.
   `agentic-pipeline@1.0.0` without the `-signal` suffix if that variant
   is what your catalog has).

### AgenticPipeline reaches `Failed` with reason `InvalidDefinition`

The reconciler validated the step/edge graph and found an error:

- `Duplicate step ID: "..."` — two steps share the same `id`.
- `Edge references unknown step ID in "from": "..."` — an edge's `from` field
  names a step that does not exist.
- Same for `to`.

Fix the spec and re-apply. The reconciler will re-process within a few seconds.

### AgenticPipeline reaches `Failed` with reason `InfraProvisionFailed` (AuditProvisioned=False)

The operator could not create the `researcher-audit` DDB table.

- If running with `INFRA_DRY_RUN=true` — dry-run mode skips real AWS calls; the
  table is never created. Remove that env var (or change `spec.audit.destination`
  to `none`) to enable real provisioning.
- If DDB Local is not running: `docker ps --filter "name=dynamodb"` — if missing,
  restart it with `docker compose -f docker-compose.local.yml up dynamodb -d`.

### Webhook trigger returns 404

The route is `POST /hooks/pipeline/:path` where `:path` must be alphanumeric plus
`_` and `-`, max 64 chars. Verify:

1. platform-api is running (`curl http://localhost:3001/health`).
2. The path you are posting to matches `triggers[].config.path` in the CR spec
   (`researcher-trigger` in the tutorial example).
3. The AgenticPipeline CR is in `Ready` phase — if it is still `Provisioning`,
   the definition has not been published to platform-api yet, so the webhook
   index has no entry for the path.

### Webhook trigger returns 503 `pipeline subsystem unavailable`

platform-api's `PipelineBridge` is not wired. This usually means the bridge
initialization block in `platform-api/src/index.ts` failed during startup.
Check the platform-api terminal for an error during boot. Common cause: missing
or incorrect DDB / Redis env vars causing the PipelineModule bootstrap to throw.

### Trigger returns 404 at `POST /api/pipelines/researcher-workflow/runs`

The module-shaped router mounts this at `/api/v2/pipelines/:pipelineId/runs`
and the legacy router mounts it at `/api/pipelines/:pipelineId/runs`. Use the
legacy path shown above — it is active for all pipeline names registered in
`DefinitionsRepository`.

### Approval resolution returns 403

In production mode (`SKIP_AUTH` not set), the approval handler verifies that the
requesting user's sub appears in the `approvers` list for the step. In dev mode
(`SKIP_AUTH=true`) this check is bypassed. If you are seeing 403 in dev, confirm
`SKIP_AUTH=true` is in the platform-api environment.

### Approval resolution returns 400 `stepId is required`

The request body must include `"stepId"` (the exact step ID from the pipeline
definition, `"approval"` in the tutorial example). Double-check the JSON body.

### Step fails immediately — LLM API key missing

The `summarize` step uses `claude-haiku-4-5`. Without an `ANTHROPIC_API_KEY`
set in platform-api's environment, the LLM step will fail. The run transitions
to `failed` and the WS stream emits a `step.failed` event.

To proceed without a real key: change the `summarize` step type to `tool-call`
with a deterministic tool, or set `ANTHROPIC_API_KEY=<your key>` before starting
platform-api.

### Run history empty after reconnect

If `curl http://localhost:3001/api/pipelines/researcher-workflow/runs/$RUN_ID`
returns 404 after restarting platform-api, the bridge's in-memory run store was
evicted. The durable fallback requires the DDB run-persistence table to be
provisioned. Verify:

```bash
aws dynamodb list-tables \
  --endpoint-url http://localhost:8000 \
  --region us-east-1 \
  --no-sign-request
```

If no run-persistence table appears, the bridge's `walFilePath` or DDB
persistence is not configured. Use `spec.persistence.walFilePath` in the CR, or
wire `PIPELINE_RUNS_TABLE` in the platform-api environment.

### `kubectl delete agenticpipeline researcher` hangs

The finalizer is blocking deletion, which means `handleDeletion` threw. Check
the operator terminal for errors. Common cause: `ControlPlaneClient.unpublish`
is timing out because Redis is not reachable. Verify Redis is up:

```bash
redis-cli -h localhost ping   # should return PONG
```

If you need to force-delete (data may be inconsistent):

```bash
kubectl patch agenticpipeline researcher \
  -p '{"metadata":{"finalizers":[]}}' \
  --type=merge
```

---

## What's next

- **Tutorial 04** — Wire a `FileUploadEndpoint` CR for presigned S3 uploads with
  optional scan policy.
- **Modify the pipeline** — Add a second LLM step, branch on conditions (`condition:
  rejected` on an edge), or add a `wait` step with a fixed delay.
- **Wire OrgIQ** — The OrgIQ researcher page (`ResearcherPipelinePage.tsx`) can
  trigger this pipeline via `POST /hooks/pipeline/researcher-trigger`. Swap the CR
  namespace back to `orgiq` and set `metadata.name: orgiq-researcher` to match the
  production CRD.
- **Add a webhook secret** — Set `spec.triggers[].config.secret` in the CR and
  sign requests with `X-Pipeline-Signature-256: sha256=<hmac>` to lock down the
  public endpoint.
- **CRD schema reference** — `crds/agenticpipeline/types.ts` for the full
  `AgenticPipeline` field catalogue including `approvalPolicy`, `persistence`, and
  all step types (`llm | tool-call | approval | webhook | wait`).
- **Feature CRD design** — `docs/feature-crds-design.md` for the full
  reconciliation flow and open questions for Phase 5+ CRDs.
