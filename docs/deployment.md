# Deployment

For the December 2026 manual recovery configuration and protected checkpoint
cleanup, read [Checkpoint cleanup and recovery operations](./checkpoint-cleanup.md)
before deploying. A full Functions deployment would restore automatic jobs that
the owner explicitly disabled.

## Purpose

This page owns Firebase Hosting, Cloud Functions, Cloud Run runner image, CI, and service-account deployment assumptions.

The gated Compute Engine workspace rollout, retained disks, gateway contract,
and VM-specific deploy prerequisites are maintained in [VM Workspaces](./vm-workspaces.md).

## Read When

Read this before changing Firebase config, deployment workflows, Cloud Functions service accounts, Cloud Run runner image selection/provisioning, Firestore/Storage rules, or GitHub Actions deployment behavior.

## Canonical Owner

- Firebase config: `firebase.json`, `.firebaserc`
- Firestore rules/indexes: `firestore.rules`, `firestore.indexes.json`
- Storage rules: `storage.rules`
- Production/preview CI: `.github/workflows/firebase-production.yml`, `.github/workflows/firebase-preview.yml`
- Functions deploy config: `functions/backendConfig.js`, `functions/.env.pi-agents-cloud`
- Runner images: `session-runner/Dockerfile*`, `session-runner/cloudbuild*.yaml`

## Current Behavior

Workspace-request model discovery, default inheritance, and caller-safe model
errors are Functions-owned. Deploy the API/reconciliation Functions before
publishing a refreshed `gcp-runner` image so grant checks and runner model
catalogs agree. The runtime image builds the latest stable pi-web-ui
release with `@earendil-works/pi-coding-agent` `1.6.0`, while retaining the
explicit managed `pi-mcp-adapter` `2.32.1` patch contract. The resolved release tag and commit identify the image source. Existing main sessions keep their old runner revision until restarted
or recreated; a canary must cover normal chat, model discovery, and one
incoming request. See the
[pi-web-ui release-resolution audit](./pi-web-ui-release-resolution.md) for
the patch disposition and build metadata contract.

```bash
firebase deploy --only functions --project pi-agents-cloud
gcloud builds submit session-runner --config session-runner/cloudbuild.gcp-runner.yaml --project pi-agents-cloud
```

Workspace-request OOM recovery is a Functions-only change. Deploy `api`,
`provisionAutomationRun`, `cleanupAutomationRun`,
`reconcileAutomationSessionProvisioning`, and `reconcileAutomationRuns` together.
The four automation workers explicitly use 1 GiB and concurrency 1 so Chrome
seed verification and parallel event delivery cannot exhaust the former 256 MiB
allocation. Seed verification streams the complete generation-pinned archive;
Chrome remains in the runner. OOM classification uses the API service account's
existing Logging Viewer permission. No runner image rebuild or main-session
revision is required. Recovered request attempts create new services with larger
resources; existing completed failures are not replayed.

```bash
firebase deploy --only functions:api,functions:provisionAutomationRun,functions:cleanupAutomationRun,functions:reconcileAutomationSessionProvisioning,functions:reconcileAutomationRuns --project pi-agents-cloud
```

Asynchronous runtime resize uses the `resizeQueuedSession` Firestore-triggered
function in addition to `api`. Deploy `functions:resizeQueuedSession` before
`functions:api`, then Hosting, when introducing this queue. The worker inherits
the API service account and provisioning secrets and uses a 540-second timeout
with event retries; its ten-minute claim prevents overlapping invocations.

Firebase Hosting serves the Vite app from `dist/`, rewrites `/api/**` to the `api` Cloud Function, rewrites `/app` and `/app/**` to the app shell, and serves the Docusaurus community build under `/community/**`.

The `/api/**` rewrite also serves public shared website previews at `/api/public-previews/{token}/...`. Those requests are intentionally unauthenticated and are authorized by unguessable preview tokens plus `publicPreviews/{token}` metadata. Deploying Share Preview or browser QA contract changes requires the Cloud Functions API revision and a rebuilt `gcp-runner` runner revision; existing running sessions need restart/recreation before they receive the new behavior.

The disposable failure-recovery injector is part of the shared runner and Functions revisions. Deploy the Functions revision before calling the session-scoped fault API, and rebuild/recreate the disposable `gcp-runner` session before hosted QA so it contains the runner routes. The injector is marker- and environment-gated; it is unavailable on ordinary sessions and does not move the production `gcp-runner` tag by itself.

The repo targets the `pi-agents-cloud` Firebase/GCP project. Use explicit project flags for remote build and deploy commands:

```bash
firebase deploy --only hosting --project pi-agents-cloud
firebase deploy --only functions --project pi-agents-cloud
gcloud builds submit session-runner --project pi-agents-cloud --tag us-central1-docker.pkg.dev/pi-agents-cloud/pi-agents/session-runner:latest
```

## Remote VM release gate (#643)

Remote VM workspace admission is a separately verified rollout. Deploy the
Functions revision before running the live canary, and always provide the
project explicitly:

```bash
firebase deploy --only functions --project pi-agents-cloud
```

The deployment must retain `mapache-api@pi-agents-cloud.iam.gserviceaccount.com`
for API/worker Functions and `mapache-runner@pi-agents-cloud.iam.gserviceaccount.com`
for per-session Cloud Run services. Confirm the deployed `api`,
`provisionQueuedSession`, remote lifecycle, and gateway Functions are healthy
before enabling new admission. The rollout case then runs against one
owner-scoped ready host and records the immutable source commit, guest image
manifest, helper version, Functions revision, gateway revision and sanitized
QA artifacts. Never put host addresses, fingerprints, private keys, or browser
tokens in the release record.

Remote workspace creation is guarded by the Functions environment value
`REMOTE_VM_ADMISSION_ENABLED`. The production workflow writes the repository
environment variable of that name to `functions/.env.pi-agents-cloud`, defaulting
to `false` and rejecting values other than `true` or `false`. Deploy the API
reader/enforcement while it is false, verify the default-deny behavior, and set
the production environment value to `true` only for the #643 canary. Rollback
is an API deployment with the value set back to `false`; this leaves existing
remote host management, gateway access, lifecycle operations, and deletion
available.

The production workflow also writes `VM_WORKSPACE_GATEWAY_HOSTS` from the
production environment variable of the same name and fails before deployment if
it is absent. This value is required by `api`, `provisionQueuedSession`, the
remote-operation reconciler and gateway resolver to publish and resolve access
URLs for existing remote workspaces. Deploy those Functions together; updating
only `api` can leave a newly-created guest running while its provisioning worker
has no gateway URL to publish.

For the #642 integration revision, the explicit command above completed
successfully on 2026-11-26 for source `7b304c2` (the merged PR commit); the
real-host canary remains the #643 gate. A host that fails
`python3 scripts/remote-vm-host/install.py --check-only --json` must remain
outside the rollout. Do not disable or delete provider dispatch during a
rollback: stop/start, authenticated gateway access and pending deletion for
already-created remote workspaces must remain available. Roll back the
Functions revision and admission setting together, then reconcile pending
operations and inventory the host's managed disks before closing the release.

The GitHub production workflow provisions Temurin Java 21 before running the
canonical Firestore Emulator checks and invokes the repository-pinned Firebase
CLI from the root lockfile. Keep those CI versions aligned with local
verification so preview and production do not drift.

Firestore appends the document-name field to composite indexes when it is not
listed explicitly. Keep only one definition for each resulting field order;
declaring both an omitted and explicit `__name__` variant makes Firebase try to
create the same production index twice and fails deployment with HTTP 409.

Workspace deletion is a Functions-only control-plane change. Deploy it with
`firebase deploy --only functions --project pi-agents-cloud`; keep the
`appConfig/automations.enabled` feature flag false until the complete
automation rollout is ready. The deletion operation retains the workspace
tombstone and its `workspaceDeletionOperations/{workspaceId}` recovery
evidence, so a failed Cloud Run or bucket operation can be resumed by the
backend without deleting unrelated storage resources.

Workspace storage recovery is an operator-only Functions service and checked-in
maintenance script. Before using it, stop every runner for the workspace and
run the retention diagnostic with `--project pi-agents-cloud`; a policy drift,
foreign bucket, enabled Object Versioning, or non-seven-day soft-delete policy
is a hard failure. The script requires an owner UID, workspace ID, and explicit
maintenance reservation for all inventory or mutation commands. Restore and
whole-tree recovery also require `--confirm workspace-storage-recovery`.

The recovery feature is deliberately disabled from normal workspace and
automation workflows until its release. Do not add a scheduled full-bucket
backup, enable Object Versioning, or deploy a rollback hook as part of this
runbook. The operator must verify the returned generation and content/hash
evidence, retain the recovery pointer as a separate checkpoint, and release the
reservation only after verification. Functions changes for this disabled
operator surface are validated in CI; production deployment is a release-time
step using the explicit project flag:

```bash
firebase deploy --only functions --project pi-agents-cloud
```

The automation agent credential broker requires the Functions secret
`AUTOMATION_AGENT_TOKEN_SECRET`; set it with
`firebase functions:secrets:set AUTOMATION_AGENT_TOKEN_SECRET --project pi-agents-cloud`
before deploying the Functions revision. The broker/API feature remains behind
the existing `appConfig/automations.enabled` rollout flag. Because the runner
adds the private Unix adapter and removes the shutdown credential from the
managed child environment, rebuild and publish `gcp-runner`, then restart or
recreate automation runners after deploying Functions:

```bash
gcloud builds submit session-runner --config session-runner/cloudbuild.gcp-runner.yaml --project pi-agents-cloud
firebase deploy --only functions --project pi-agents-cloud
```

Do not enable the automation feature as part of this implementation; a later
rollout must verify broker expiry/refresh, boot revocation, and sibling-workspace
isolation first.

The main Agent's read-only `/automations` mount is a Cloud Run template change
owned by Cloud Functions. No Hosting deploy or runner image rebuild is required.
New main sessions receive the mount at creation; restart an existing main
session to create a Cloud Run revision with the mount:

```bash
firebase deploy --only functions --project pi-agents-cloud
```

Persistent tool installs use the same Functions-owned Cloud Run template path:
`/workspace/.local` is workspace storage and `/root/.local` is an owner-scoped
GCS FUSE mount. The mount is prepared from the configured
`USER_TOOLS_STORAGE_BUCKET` or the Firebase default bucket, so deploys must
retain runner object access to that bucket. New sessions receive the mount at
creation; existing services need a restart/revision or recreation. The PATH
bootstrap and seeded installation guidance are in the `gcp-runner` image, so
build/publish the runner and deploy Functions in this order:

```bash
gcloud builds submit session-runner --config session-runner/cloudbuild.gcp-runner.yaml --project pi-agents-cloud
firebase deploy --only functions --project pi-agents-cloud
```

No Hosting deploy is needed for this runtime-only change. N64-specific services
remain outside the rollout.

Queued session provisioning retains the workspace runtime reservation when a
Cloud Run operation poll is interrupted while the service still reports a
pending terminal condition. The Firestore-triggered provisioning worker
propagates that pending result so Eventarc retries the recorded operation; it
must not mark the session failed or release authority until Cloud Run confirms
a terminal failure or absence. This prevents an ambiguous control-plane read
from making the starting runner fail its own authority check before binding
port 8080. This behavior is owned by `functions/cloudRun.service.js` and
`functions/provisioning.worker.js` and requires a Functions deployment; it does
not require rebuilding `gcp-runner`.

The catalog exposes one supported runner image, `gcp-runner`. The checked-in
Cloud Build file uses a private content-addressed cache for the validated
pi-web-ui runtime. Provision the cache bucket once before the first build and
grant the Cloud Build service account object viewer/creator access without
delete or overwrite access:

```bash
gcloud storage buckets create gs://pi-agents-cloud-build-cache \
  --project pi-agents-cloud --location us-central1 \
  --uniform-bucket-level-access --public-access-prevention
BUILD_SERVICE_ACCOUNT="$(gcloud builds get-default-service-account \
  --project pi-agents-cloud)"
gcloud storage buckets add-iam-policy-binding gs://pi-agents-cloud-build-cache \
  --member="serviceAccount:${BUILD_SERVICE_ACCOUNT}" \
  --role=roles/storage.objectViewer --project pi-agents-cloud
gcloud storage buckets add-iam-policy-binding gs://pi-agents-cloud-build-cache \
  --member="serviceAccount:${BUILD_SERVICE_ACCOUNT}" \
  --role=roles/storage.objectCreator --project pi-agents-cloud
```

The catalog exposes one canonical runner image, `gcp-runner`, at the stable
package reference
`us-central1-docker.pkg.dev/pi-agents-cloud/pi-agents/gcp-runner:stable`.
Build the candidate with the checked-in Cloud Build file, record its immutable
digest, and promote the stable channel only from that digest:

```bash
gcloud builds submit session-runner --config session-runner/cloudbuild.gcp-runner.yaml \
  --substitutions=_IMAGE=us-central1-docker.pkg.dev/pi-agents-cloud/pi-agents/gcp-runner:manual \
  --project pi-agents-cloud
# Use the verified gcp-runner@sha256:... reference for canary/rollout evidence.
firebase deploy --only functions --project pi-agents-cloud
firebase deploy --only hosting --project pi-agents-cloud
```

Functions must deploy before Hosting so the API recognizes the catalog,
capability metadata, reservation, and signed browser access fields. A canary
must exercise Chrome launch, authenticated noVNC, MCP/QA attachment, popup
windows, persistence, shell coexistence, stop, and replacement launch; delete
the canary sessions and workspace afterward.

The previous `session-runner:gcp-runner` and `session-runner:pi-chrome`
references remain explicit compatibility aliases for rollback and existing
session documents. The catalog resolves them to `gcp-runner`; new session
records use the stable package and sessions with an observed digest execute
that immutable reference. Do not delete legacy tags or their digests until no
Cloud Run service/revision depends on them and the rollback window is closed.

Production Cloud Functions run as `mapache-api@pi-agents-cloud.iam.gserviceaccount.com`. Per-session Cloud Run services run as `mapache-runner@pi-agents-cloud.iam.gserviceaccount.com`. Do not use `mapache-session-runner@...`; that service account does not exist in the project. The API service account must have `roles/iam.serviceAccountUser` on the runner service account, `roles/eventarc.eventReceiver` on the project so Firestore-triggered 2nd-gen functions can receive events, and `roles/logging.viewer` so the authenticated session Logs modal can read the selected runner's Cloud Run entries. Restore the project-level bindings with:

Scheduled automation workspace buckets keep this same identity boundary. The
control plane, running as the mandated `mapache-api` identity, applies an
idempotent bucket-level `roles/storage.objectUser` binding for
`mapache-runner`; it never grants the runner project-wide storage access or
bucket administration. Before changing IAM, the backend verifies the explicit
project, bucket name, workspace/owner labels, uniform bucket-level access, and
public-access-prevention metadata. Existing unrelated IAM bindings are
preserved and stale-etag updates retry with a bounded compare-and-set loop.

One shared runner service identity can still read any other bucket to which
that identity has been granted. Per-workspace IAM is not advertised as a raw
GCS tenant sandbox; API and agent-tool ownership checks remain the enforced
workspace boundary. Use explicit project flags for any manual IAM inspection or
repair, for example `gcloud storage buckets get-iam-policy gs://BUCKET
--project=pi-agents-cloud`.

```bash
gcloud projects add-iam-policy-binding pi-agents-cloud \
  --member serviceAccount:mapache-api@pi-agents-cloud.iam.gserviceaccount.com \
  --role roles/eventarc.eventReceiver \
  --condition=None

gcloud projects add-iam-policy-binding pi-agents-cloud \
  --member serviceAccount:mapache-api@pi-agents-cloud.iam.gserviceaccount.com \
  --role roles/logging.viewer \
  --condition=None
```

`.github/workflows/runner-images.yml` detects changes affecting the stable
`gcp-runner` and `remote-vm-runner` packages. Pull requests build
`pr-<number>-<source-commit>` canaries without moving `:stable`. Main pushes
build immutable `sha-<full-source-commit>` tags, refuse an existing immutable
tag, and may promote `:stable` only from the verified digest. The release
record contains the package, tag, immutable reference, digest, source commit,
and Cloud Build URL; keep this contract in `functions/runnerReleases.json` and
`scripts/runner-image-release.mjs`.

Runner-image jobs submit Cloud Builds asynchronously and poll the Cloud Build API for an authoritative terminal status. They do not stream the default Cloud Build log bucket, so the GitHub Actions service identity needs build submission/status permissions but does not need log-object read access. A successful status gates digest lookup and compatibility-tag publication; failure, internal error, timeout, cancellation, expiration, or an unknown status fails the matrix job. Each successful job summary records the Cloud Build URL, immutable image tag, digest, and source revision.

GitHub Actions preview and production workflows install root, `community/`, `functions/`, and `session-runner/` dependencies, run the fast checks, build the app/community output, and deploy to Firebase. Production writes `functions/.env.pi-agents-cloud` before deploy with the expected service account params plus `QA_LOGIN_UID`, `QA_LOGIN_EMAIL`, `QA_LOGIN_DISPLAY_NAME`, `GOOGLE_OAUTH_CLIENT_ID`, and `GOOGLE_OAUTH_REDIRECT_URI` from GitHub Actions variables. When browser SSH egress is configured, the repository Actions variable `BROWSER_EGRESS_CONFIG_SECRET` must contain its numeric version-pinned Secret Manager resource (for example, `projects/pi-agents-cloud/secrets/browser-ssh-egress/versions/2`); the production workflow fails before deployment if it is missing so a merge cannot silently disable gateway management.

Browser QA login uses a Functions secret plus configured QA account params. Configure `QA_LOGIN_SECRET` as a Firebase Functions secret, and set `QA_LOGIN_UID`, `QA_LOGIN_EMAIL`, and optionally `QA_LOGIN_DISPLAY_NAME` for the deployed function. The QA account must also be present in `appConfig/access` when the app allowlist is enabled. The API service account needs `roles/firebaseauth.admin` so it can create or update the controlled QA Firebase Auth user before minting the custom token.

MCP management changes require both the Functions API revision and the `gcp-runner` runner revision. Functions owns the workspace MCP config API and passes `MCP_CONFIG` into Cloud Run. The runner image must be rebuilt when the baked `pi-mcp-adapter`, image-owned automation MCP server, or seeded guidance skill changes; existing Cloud Run sessions need restart or recreation before they receive updated MCP config or image contents. The automation MCP broker route is feature-gated with the rest of the automation rollout and does not enable the product flag.

Google Workspace MCP connectivity additionally requires the configured OAuth client ID/redirect URI and the `GOOGLE_OAUTH_CLIENT_SECRET`, `GOOGLE_OAUTH_STATE_SECRET`, and `GOOGLE_OAUTH_ENCRYPTION_KEY` Functions secrets. Gmail permanent deletion is an explicit, default-off connection setting that adds the restricted `https://mail.google.com/` scope only during reconnect; ordinary read/write connections do not need reauthorization. Deploy the Functions API before testing OAuth or provisioning, then rebuild the affected runner image for the Gmail archive/delete tool changes. Existing sessions keep their previous environment until restart or recreation, and existing accounts must be reconnected plus their sessions restarted after enabling the additional Gmail scope. Use the explicit production commands:

```bash
firebase deploy --only functions --project pi-agents-cloud
gcloud builds submit session-runner --config session-runner/cloudbuild.gcp-runner.yaml --project pi-agents-cloud
```

The storage model, scope catalog, and rollback/revoke procedure are documented in [Google Workspace MCP connectivity](./google-workspace-connectivity.md).

Running-session Google token renewal also deploys the dedicated `googleMcpToken` Function. That Function must retain the OAuth client-secret and encryption-key bindings, while the runner receives only its URL, a safe connection ID, and the existing per-session shutdown credential. Rebuild `gcp-runner` after changing `session-runner/google-workspace-mcp/`. Restart or recreate existing sessions after the Functions and image rollout because old Cloud Run revisions do not contain the refresh URL or refreshed MCP wrapper.

Cloud Run create, update, and delete operations use a 480-second polling deadline by default, configurable with `CLOUD_RUN_OPERATION_TIMEOUT_MS`. The API and queued-provisioning Functions use 540-second request timeouts, leaving one minute for readiness reconciliation and Firestore updates. This window intentionally exceeds Cloud Run control-plane backoff intervals that can defer an operation retry for five minutes; a shorter poll can delete a viable service before Cloud Run performs that retry. When create polling genuinely times out, Functions reconciles an already-ready service before reporting failure; otherwise it requests service deletion so a healthy but inaccessible runner is not left orphaned. Provisioning failures always record a user-safe `lastError`.

Per-session Cloud Run service IDs are derived from the Firestore session ID as a stable hashed `session-` identifier shorter than Cloud Run's 50-character limit. The resolver preserves an existing valid service ID for updates and repairs legacy or overlong IDs during service recreation, so operation-based session document IDs cannot make provisioning fail at the Cloud Run create request.

Active session service templates set `minInstanceCount: 1` and `maxInstanceCount: 1`. Managed pi-web-ui services also set the Cloud Run v2 `template.containers[].resources.cpuIdle` field to `false`, keeping CPU available for browser-independent work. Their persisted `longRunning` policy is off by default: the idle reaper automatically pauses an eligible managed runtime unless the user explicitly enables Long-running, which bypasses automatic pause for background work. Workspace Pause remains available in either state. Historical unmarked sessions retain the existing idle reaper and template behavior but cannot be restarted or reprovisioned after the one-runner backend cutover. Managed restart and resize first request the runner's bounded quiesce/final-save acknowledgement, delete the old service, confirm deletion, and only then reserve a new runtime generation and create its replacement. A failed acknowledgement, uncertain deletion, or startup failure leaves safe recoverable metadata and does not start a successor. Deploy Functions before validating this behavior, and restart, resize, or recreate an older managed session because an existing Cloud Run template retains its previous scaling values. Runner bootstrap-failure reporting additionally requires rebuilt affected standard runner images; older revisions can still leave Firestore at `running` after a later instance-start failure.

The embedded pi-web-ui rollout is now the default for newly created supported workspaces: Functions writes the fixed `agentUiVersion` marker and forces every new session to the curated `gcp-runner` image, ignoring client image fields. The deployment-only `scripts/mark-agent-workspace.mjs --project=pi-agents-cloud --confirm-qa=pi-web-ui-v1 --uid=<owner-uid> --workspace-id=<qa-workspace-id>` helper remains only as a controlled, owner-verified migration/rollback procedure; it accepts no image or version input from the browser. Access responses omit `agentUrl` until all compatibility and generation checks pass. Keep historical HubSpot source metadata and legacy records recoverable; do not mass-convert them.

Provisioning is idempotent by operation ID. Session creation persists the operation and attempt metadata before queueing, and the Functions transaction claims each worker attempt before sending a Cloud Run create request. Retries with the same `operationId` converge on the same session and Cloud Run service; completed operations return the existing session. If Cloud Run reports that the fixed per-session service already exists, provisioning polls and adopts it only after it becomes ready instead of recording a false failure. Other failures retain a safe error plus a retryable flag for controlled retry paths. The deployed `provisionQueuedSession` Firestore trigger handles queued records outside the client request, so create-session callers should treat the returned session as in progress and follow its Firestore status changes. That trigger must bind the GitHub App ID/private-key secrets and Google OAuth client/state/encryption secrets because connected GitHub and Google Workspace provisioning resolves credentials outside the API function.

Workspace sync-writer ownership is also controlled by Functions transactions. The post-cutover session reservation admits one `gcp-runner` runner per workspace and persists its writer lease together with managed runtime generation state; stop, delete, worker/Cloud Run provisioning failure, and the `reconcileWorkspaceSyncWriters` scheduled function release or repair the lease. Deploy the scheduled function with the Functions revision so existing workspaces can recover from stale owners.

The runner's compatibility default for a missing `WORKSPACE_SYNC_ROLE` is `writer`, preserving upload behavior for existing services. New reader services receive the role from Functions and skip worktree/archive uploads and deletion reconciliation; they can still restore workspace state at startup and use explicit sync-down.

Running sessions also persist the immutable Cloud Run image digest. The `refreshRunnerImageFreshness` scheduled function compares that digest with the current Artifact Registry digest behind each curated image tag and records `latest`, `stale`, or `unknown` for the frontend. Artifact Registry lookup failures remain unknown and never claim that a session is current.

The HubSpot migration has one migration-specific export command at
`scripts/hubspot-pi-web-export.mjs`. It reads the restricted Task 1 inventory,
requires explicit owner/workspace/session IDs plus the exact source prefix and a
separate output prefix, and defaults to a no-write inspection plan. An execute
run additionally requires local materialized workspace and selected-session
roots plus a controller module implementing the actual source `quiesce()` and
`stop()` operations. The exporter refuses a non-quiescent proof, source/output
prefix or path collisions, an existing output directory, and source mapping
mismatches. It preserves hidden files, `.git`, binary bytes, selected-session
JSONL, and referenced readable attachments in a restricted checksummed backup;
Chrome profile state and other sessions are explicitly excluded. A trailing
incomplete JSONL record is preserved and flagged in the manifest. This command
is preparation for the later rehearsal/cutover tasks: do not run it against the
live HubSpot source during ordinary deployment work, and never write to the
source prefix.

The companion importer lives under `scripts/migrations/pi-web-ui-hubspot/`. It
requires a verified export plus explicit new owner/workspace/session IDs,
storage prefix, and separate target roots for `/workspace`, flat Pi sessions,
non-secret Pi config, and UI data. It rejects source/target identity or prefix
overlap, checksum/path/symlink failures, credentials, unsupported history, and
targets containing work. It stages the copy, validates discovery and opening
through the pinned Pi SDK's `SessionManager.listAll` and `SessionManager.open`,
then installs the fixed layout without starting an agent or model turn. The
only managed-config rewrite is in the copied settings file: conflicting
`pi-goal-x` package/launch declarations are removed and recorded in the
comparison report; the backup remains unchanged. Use `--verify-only` for
cutover or rollback evidence, and pass `--execute` only for an isolated target.

### Runner registry retention

`scripts/runner-registry-cleanup.mjs` owns the cleanup policies for the
`us-central1` Artifact Registry repository `pi-agents`. Recognized PR images expire two days after image creation; revision-tagged
releases expire after seven days. Untagged images, custom QA tags, `:stable`
compatibility tags, legacy `session-runner` aliases, and unrelated packages are
retained. Historical duplicate-variant tags are recognized. A keep rule overrides deletion for
digests referenced by Cloud Run service templates, existing revisions, and jobs.
An unresolved deployed image or incomplete inventory aborts the refresh.

The native policy cannot query Cloud Run. The maintenance script inventories
all service regions, resolves actual revision digests, and writes
inventoried tag prefixes plus a digest keep list. Prefixes are limited to 64
characters by Artifact Registry, so digest keep rules include `sha256:` and the
first 57 hexadecimal characters; a matching prefix always retains the image.
New builds enter cleanup on the next successful refresh. `.github/workflows/runner-registry-cleanup.yml`
refreshes every six hours once merged into `main`; failed refreshes retain the
previous policy. Watch workflow failures: stale policies retain old images and
cannot discover deployments made after their snapshot. Before manually deploying
an old PR/revision image, disable deletion with the dry-run command, deploy, then
refresh/apply so the new deployment is protected. Normal new sessions use the
protected compatibility tag. Do not reuse revision/PR tags for different digests.

```bash
node --test scripts/runner-registry-cleanup.test.mjs
node scripts/runner-registry-cleanup.mjs --project=pi-agents-cloud --mode=plan
node scripts/runner-registry-cleanup.mjs --project=pi-agents-cloud --mode=dry-run
node scripts/runner-registry-cleanup.mjs --project=pi-agents-cloud --mode=apply
```

Plan mode is read-only and reports eligible digests with native prefix/age/keep
semantics. Dry-run installs the policies without deletion; apply enables native
background deletion and verifies the persisted rules. Google may take about a
day to process either mode; a local plan is not Google's completed dry-run audit.
Retention uses image creation time, not last pull or tag-update time. Keep the
plan output as operational evidence. The workflow identity needs Cloud Run
service/revision/job read access and Artifact Registry inventory and repository
update permissions. No Functions deployment, runner rebuild, or service restart
is needed. See [Google's cleanup policy documentation](https://docs.cloud.google.com/artifact-registry/docs/repositories/cleanup-policy).

## Invariants

- Always pass `--project pi-agents-cloud` to remote Firebase/GCP commands.
- Keep Functions and runner service accounts separate.
- Functions changes require a Functions deploy before handoff unless the user explicitly asks not to deploy.
- Keep `CLOUD_RUN_OPERATION_TIMEOUT_MS` below the API Function timeout so timeout reconciliation and Firestore updates have time to complete.
- Share Preview, browser QA, and managed Agent runtime changes that touch `session-runner/` require rebuilding and pushing `gcp-runner`; existing sessions keep their current runner revision until restarted or recreated.
- Keep `QA_LOGIN_SECRET` out of source files, browser builds, logs, and checked-in QA artifacts.
- Runner image changes require a Cloud Build push; existing Cloud Run services keep their current image/revision until restarted, recreated, or updated.
- The `gcp-runner` image build validates `python3 --version`, and the runner unit suite keeps that Python 3 contract aligned with the Dockerfile.
- The supported runner image package is `gcp-runner` with `:stable`; immutable release tags use `sha-<full-source-commit>`. The legacy `session-runner` aliases remain protected for the compatibility and rollback window; historical Cloud Run services are not purged by this cutover.
- Chrome image builds run the bounded `check-chrome-runtime.js` and `chrome-smoke.js` checks before publishing, but production canary verification is still required after Functions and Hosting deploy.
- Chrome desktop supervision changes require rebuilding and publishing `gcp-runner`; existing Cloud Run services retain their current runner revision until restarted or recreated. The runner gates dependent process launch on Xvfb readiness and requires CDP plus loopback VNC readiness before reporting a browser runtime as ready. No Functions or Hosting deployment is needed when the browser status/API contract is unchanged.
- Do not put developer maintenance notes under `community/`.

## Verification

- `npm run check`
- For deploy-sensitive changes, inspect the relevant GitHub Actions workflow.
- For Functions deploys, report the command and outcome.

## Last Verified Assumptions

- 2026-06-17: `firebase.json`, `.firebaserc`, and root package scripts match this page.

## Related Docs

- [Testing](./testing.md)
- [Runtime containers](./runtime-containers.md)
- [Backend API architecture](./backend-api-architecture.md)
- [Frontend/Functions/runner compatibility matrix](./guides/frontend-functions-runner-compatibility.md)
