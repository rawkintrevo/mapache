# Testing Strategy

This repo uses a small test pyramid that keeps pull-request checks fast while leaving browser, Cloud Run, and LLM-assisted regressions for explicit or scheduled runs.

## Test Layers

### Unit tests

Unit tests cover pure helpers and validation logic that can run without Firebase emulators, live Google Cloud APIs, browsers, or runner containers.

Locations:

- `functions/*.helpers.test.js` for backend helper modules.
- Frontend helper tests should live next to the tested helper under `src/` using `*.test.js` or in `src/__tests__/` when a shared fixture is needed.
- Runner helper tests live under `session-runner/lib/` as `*.test.js` when the helper can be isolated from Express, PTY, Cloud Storage, and GitHub. Native upstream persistence and managed-agent boundary helpers follow this pattern.
- Remote VM gateway tests live under `vm-gateway/` and cover streaming HTTP,
  WebSocket relay, credential stripping, bounded reauthorization, target
  validation, and SSH transport setup. Resolver authorization tests live in
  `functions/vmGatewayResolve.service.test.js`.
- Remote VM connection-broker authorization and guest materialization tests
  live in `functions/remoteVmCredentials.service.test.js` and
  `session-runner/lib/remoteCredentials.service.test.js`; they cover selected
  provider entries, generic environment/MCP and Google material, generation
  fencing, owner isolation, and reserved-environment injection rejection.

Default commands:

```bash
npm --prefix functions test
npm run test:frontend
npm --prefix session-runner run lint
npm --prefix vm-gateway test
node functions/vmGatewayResolve.service.test.js
node functions/remoteVmCredentials.service.test.js
node --test session-runner/lib/remoteCredentials.service.test.js
```

### Integration and contract tests

Integration tests cover boundary behavior between modules without deploying live infrastructure. They should prefer in-process route handlers, mocked Firebase Admin clients, mocked Cloud Run clients, and temporary local workspaces over live GCP calls.

Locations:

- `functions/__tests__/` for route parsing, API contract, ownership, validation, and error-response tests around `functions/index.js` and extracted backend modules.
- `session-runner/__tests__/` for Express route contracts, token gates, preview path validation, Git command orchestration, and workspace sync behavior that can run with temporary directories and mocked services.
- `src/__tests__/` for React workflow/component smoke tests. These run with Vitest, jsdom, and React Testing Library, and should mock Firebase, runner, and API boundaries so they stay local-only.

These tests should become part of `npm run check` only when they are deterministic, local-only, and fast enough for PR feedback.

### End-to-end tests

End-to-end tests exercise the hosted app or local Firebase emulator plus browser behavior. They validate user-visible workflows rather than implementation details.

Locations:

- `e2e/` for Playwright or equivalent browser flows.
- `e2e/qa/` for explicit Chrome DevTools-assisted QA manifests. These tests are opt-in only and should be run only when the user directly asks for QA, smoke, browser, or end-to-end testing. `workspace-request-grants.json` covers the two-workspace owner grant UI path.
- `e2e/qa/cases/workspace-request-await.json` covers the managed Agent's
  single-submit, active wait, and automatic answer path against a disposable
  same-owner target after the updated runner image is available.
- `docs/guides/*-regression-checklist.md` for human-readable scenario checklists that are not automated yet.

Candidate flows:

- Authentication and app shell load.
- Blank workspace create/open/delete.
- Session create/open/stop/delete with terminal access-token validation.
- GitHub workspace clone/resume/status/push behavior.
- `pi-web` preview status, static preview, proxy preview, and browser log capture.
- Chrome-image desktop readiness, authenticated browser access, persistent profile archive behavior, and Pi provider handoff.
- Native upstream Goal persistence and explicit paused/resume behavior inside the embedded Agent surface.
- Managed pi-web runtime behavior through one explicitly marked disposable `gcp-runner` workspace, including upstream agent/tools, multiple histories, terminal/shell, native Goals, read-only credentials/MCP probes, Chrome/Preview, access renewal, stop/restart, resource changes, Long-running persistence and idle-policy behavior, and deterministic failure-recovery assertions.
- Runtime availability schedule boundaries and daylight-saving resolution, disabled/selected weekdays, manual-pause suppression, idle bypass during open windows, direct Cloud Run deletion without runner grace at close, lifecycle retries, and deletion/capacity fencing are covered by `functions/runtimeSchedule.helpers.test.js`, `functions/workspaceRuntimeSchedule.service.test.js`, `functions/sessionLifecycle.service.test.js`, and `functions/cloudRun.service.test.js`.

Routine browser QA and standard session-creation validation focus on the supported `gcp-runner` runner. Historical runner records may be inspected for cleanup, but retired runner families are not launch targets.

E2E tests should not run in normal PR workflows until they are reliable, bounded, and credential-light. Run them manually before risky deploys and in scheduled workflows once automation exists.

### Nightly and release regression tests

Nightly tests are allowed to be slower and may use deployed preview environments, real Firebase services, or short-lived Cloud Run sessions when credentials are available.

Locations:

- `.github/workflows/` for scheduled or manually dispatched workflows.
- `e2e/nightly/` for slower browser, GitHub App, Cloud Run lifecycle, and package-manager regression suites.
- `artifacts/` or workflow-uploaded artifacts for screenshots, traces, request logs, terminal transcripts, runner logs, and generated summaries.

Nightly suites should include cleanup that stops and deletes created Cloud Run services and removes temporary workspaces.

## Fast PR Checks

The default root command is:

```bash
npm run check
```

It runs:

1. Developer docs relative-link validation.
2. Firestore Emulator security-rule and automation-index contract tests using the
   repository-pinned `firebase-tools` CLI and Java 21 runtime.
3. Cloud Functions unit tests and syntax lint.
4. Session runner JavaScript syntax lint and unit tests.
5. Frontend smoke tests.
6. Full Vite app and Docusaurus community build.

Firebase preview and production workflows should keep mirroring this fast set: install root, `community/`, `functions/`, `vm-gateway/`, and `session-runner/` dependencies; run Functions tests; run runner syntax checks; run frontend smoke tests; then build. The remote-VM gate includes gateway authentication, SSH pooling and WebSocket regression tests. Live Cloud Run provisioning, browser E2E, and LLM-assisted regressions stay out of the default PR path.

The `Runner Images` workflow has a separate fast-path guard for pull requests:
Cloud Build passes `MAPACHE_SKIP_UPSTREAM_TESTS=1` to the `gcp-runner` Dockerfile,
which still resolves the pinned release, installs dependencies, runs the upstream
typecheck and web build, and executes the image startup smoke test, but skips the
upstream repository's full test suite. Pushes to `main` and manually dispatched
release builds pass `MAPACHE_SKIP_UPSTREAM_TESTS=0` and retain the full suite.
For a local fast build, use `--build-arg MAPACHE_SKIP_UPSTREAM_TESTS=1`; use `0`
when reproducing release validation.

## Slower Checks

Disposable VM provider fixtures and retained-disk migration contracts are
listed in [VM Workspaces](./vm-workspaces.md). The live VM harness remains
explicit and must use an isolated `pi-agents-cloud` workspace and retained disk.

Run slower checks when a change touches the related subsystem:

- Backend routing or ownership: route/contract tests and Firebase emulator checks when available.
- Runner terminal, preview, PTY, workspace sync, or Git behavior: runner integration tests plus the relevant human checklist until automated E2E exists.
- Frontend workspace/session UI: frontend smoke tests once added, plus Playwright E2E for critical flows.
- Session sizing: `functions/sessionResources.helpers.test.js`, `src/utils/sessionResources.test.js`, `SessionResourceSelector.test.jsx`, `SessionModal.test.jsx`, `SessionEditModal.test.jsx`, and the opt-in `e2e/qa/cases/session-resource-sizing.json` case cover catalog parity, preset/custom inference, estimate formatting, invalid pairs, create/edit payloads, resize payloads, and compact summaries.
- Deployment, service accounts, Cloud Run provisioning, or Firebase rules: staging deploy or scheduled workflow with explicit `--project pi-agents-cloud` flags.
- Managed pi-web-ui runtime changes: build the local `gcp-runner` image, then run the opt-in
  `session-runner/lib/piWebUi.localVertical.test.js` suite with
  `MAPACHE_RUN_PI_WEB_UI_VERTICAL=1`. The suite uses a deterministic local model and MCP
  fixture through the real pi-web-ui server, gateway, WebSocket, terminal, Goal, checkpoint,
  and restart paths; it does not require paid model or cloud credentials. This is local
  integration coverage, not hosted/browser QA.
- Remote-libvirt guest-image changes: run `python3 -m unittest discover -s
  scripts/remote-vm-guest -p 'test_*.py'` and
  `scripts/remote-vm-guest/build-image.py --dry-run`. A real build additionally
  requires the pinned Ubuntu artifact, an immutable `gcp-runner` payload,
  `qemu-img`, and `virt-customize`; an isolated KVM boot/readiness/reboot proof
  is reserved for the #643 rollout gate. On a prepared host, run
  `sudo python3 scripts/remote-vm-host/verify-guest-agent.py mapache-ws-ID
  --after-stop-start` to demonstrate the host-local channel with only
  `guest-ping` and `guest-get-osinfo`; never substitute arbitrary
  `qemu-agent-command` input.
- Remote-libvirt lifecycle changes: run
  `node --test functions/remoteVmLifecycle.service.test.js
  functions/runtimeProvider.helpers.test.js functions/runtimeProvider.service.test.js`,
  `node --test functions/sessionLifecycle.service.test.js
  functions/workspaceRuntimeSchedule.service.test.js`, and
  `python3 -m unittest scripts/remote-vm-host/test_host_tools.py`. The local
  fixtures cover deterministic guest identity, serialized capacity admission,
  duplicate requests, stop/resume disk retention, lost SSH responses, offline
  deletion retry, owner fencing, and the no-idle/no-scheduled remote policy.
  A real isolated-host create/stop/start/delete and reboot-persistence proof is
  reserved for #643.
- Runner image cache changes: provision the private `pi-agents-cloud-build-cache` bucket as
  described in [Deployment](./deployment.md), then run three Cloud Builds with the same
  source inputs. The first build is the cold miss; a second fast build submitted from a
  fresh worker must log `cache decision=hit` and reuse the validated artifact without
  running the upstream suite; changing a managed patch or resolved dependency must
  produce a different key and a miss. Fast misses must not publish an untested cache
  object; release builds publish only after the full suite passes. Save the Cloud Build
  URLs and the `cache decision`, `reason`, and `elapsedMs` lines in the release evidence.
  The image build also fails unless its started container serves `/agent/` and every
  referenced JavaScript bundle.
- One-off HubSpot export changes: `node --test scripts/hubspotPiWebExport.test.mjs`.
  These fixtures stay local and verify restricted inventory matching, dry-run defaults,
  quiescence/stop gating, source/output collision rejection, hidden files, `.git`, binary
  bytes, selected history, attachment references, and immutable manifest metadata.
- One-off HubSpot import changes: `node --test scripts/migrations/pi-web-ui-hubspot/import.test.mjs`.
  These fixtures build a checksummed export, verify manifest/path/symlink safety, import
  the flat session layout through the actual pinned Pi SDK list/open APIs, preserve
  branches and bytes, record the intentional `pi-goal-x` settings cleanup, protect new
  target work, and prove repeat/verify-only behavior without model execution.
- Hosted pi-web QA manifests: use `e2e/qa/cases/pi-web-marked-workspace-setup.json`
  followed by the functional, Long-running policy, history/resource, or failure-recovery case. These
  cases are opt-in and blocked when the explicitly marked disposable workspace,
  existing provider, read-only connector, browser, cloud service, or named
  deterministic fault harness is unavailable. The failure-recovery harness is
  enabled only for a session carrying `QA_CASE=pi-web-failure-recovery` and
  `MAPACHE_QA_FAULT_HARNESS=pi-web-failure-recovery-v1`; its checked-in scripts
  arm and consume faults through the authenticated session API. Short-lived
  access fixtures renew on a bounded proportional schedule so the embedded
  Agent iframe can settle before its next refresh. Migration instructions are in
  `e2e/qa/migration/hubspot-import-checks.md`; they never authorize a live
  HubSpot source write or CRM mutation.

### Shared workspace storage live harness

Run `node scripts/automation-storage-live-harness.mjs run --project
pi-agents-cloud --storage-rate-usd-per-gib-month CURRENT_US_CENTRAL_STANDARD_RATE`
with credentials that can create/delete disposable Cloud Run services and
buckets. The harness creates two gen2 Cloud Run fixture runners using the
native `shared-gcsfuse-v1` mount, checks cross-runner visibility,
overwrite/delete/rename, symlink behavior, Git with private metadata,
package/script execution, concurrent same-file outcomes, anonymous bucket
denial, retention policy, and private-state boundaries, then tears down live
resources. It writes sanitized machine-readable checks under
`artifacts/automation-storage/`; soft-deleted bytes remain billed for the
configured seven-day window after cleanup. Supply the current
[Cloud Storage pricing](https://cloud.google.com/storage/pricing) rate at run
time rather than relying on a stale hard-coded price. `--keep` is an explicit
debugging exception and leaves services/buckets for manual cleanup.

### Automation lifecycle harness

Run `node scripts/automation-lifecycle-harness.mjs run --project
pi-agents-cloud` for deterministic lifecycle evidence. It exercises cron
admission, immutable snapshots, main-session exclusion, concurrency, stop and
restart paths, duplicate/lost callbacks, and final Cloud Run cleanup. The
optional `--live --runner-url URL` mode adds a disposable runner health probe;
it does not enable the product flag or mutate production definitions.

Functions unit tests cover friendly output-folder naming, idempotent aggregate
prefix creation, the main Agent's read-only `/automations` mount beside local
and shared `/workspace` templates, and the Agent-readable path returned by run
history.

### Automation browser management QA

The opt-in `e2e/qa/cases/automation-management.json` case covers workspace
navigation, storage preparation gating, disabled definition save, schedule and
timezone controls, concurrency, global history navigation, and cleanup. Run it
through the Chrome DevTools-assisted QA workflow after providing an authorized
disposable backend and QA account. Browser execution is intentionally outside
the default PR check.

The management case should be extended with the user-menu Running instances
surface when a disposable account has one active main session, two automation
runs, and a cleanup failure. Verify filtering, cursor paging, keyboard/mobile
layout, targeted Stop behavior, workspace/history links, and that switching
accounts leaves no stale inventory. Recovery-editor QA should verify the
skip/latest and no-retry/safe controls, the replay acknowledgement requirement,
revision conflict retention, and run-history catch-up/retry lineage.

## LLM-Assisted Regression Suite

LLM-assisted regression checks are useful for broad UI and workflow review, but they must be deterministic enough to produce actionable failures.

Recommended location:

- `e2e/qa/scripts/` for reusable single-action QA scripts.
- `e2e/qa/cases/` for ordered QA cases that compose scripts and other cases.
- `e2e/llm-regression/` for prompts, scenario manifests, fixtures, and result parsers.
- `.github/workflows/` for a `workflow_dispatch` and optional nightly schedule after the suite is stable.

Chrome DevTools browser QA can reach the signed-in shell through the QA custom-token flow. Before opening `/app`, set `mapache.qaLogin=1` and `mapache.qaSecret=<secret>` in browser storage, or use `/app?qaLogin=1&qaSecret=<secret>` for a one-time login trigger. The frontend removes `qaSecret` from the URL after reading it. The backend route is `POST /api/qa/custom-token`, backed by `functions/qaAuth.service.js`, and requires the configured QA account to pass the same app allowlist as normal users.

QA manifests under `e2e/qa/` are executable instructions for agents, not default checks. A script is one reusable browser action, such as QA login. A case is a sequence of actions and assertions, and may reference scripts with `useScript` or other cases with `useCase`. The baseline case is `e2e/qa/cases/login.json`; it verifies the stable signed-in Navigation shell so it works for both empty and previously used QA accounts. Follow-on cases should compose it instead of duplicating login steps.

When running the local Vite app for browser QA, keep screenshots, console logs, network dumps, traces, and result JSON under `artifacts/qa/`. The dev server ignores `artifacts/**`, so writing QA evidence there does not consume extra file watchers or crash the app under test.

Some sandboxed hosts still cannot launch a standalone local Chrome or Chromium CLI reliably for headless QA because the browser process itself fails before page load. In this repo, checked-in `e2e/qa/` manifests should be executed through Chrome DevTools-assisted QA rather than assuming raw headless-browser or Playwright launches are available everywhere.

Chrome-image QA attaches to the runner-owned headed browser through CDP. It must verify that QA actions are visible in noVNC, that the shared browser and user tabs remain open after the run, and that reports stay under `$MAPACHE_QA_DIR` without cookies, response bodies, credentials, or profile paths. The checked-in `mapache-chrome` skill and `mapache-chrome-status` command are the supported diagnostics; QA must not launch a second Chromium instance.

The initial QA catalog covers signed-in shell and empty states, top-navigation workspace and account controls, profile usage, blank and GitHub workspace creation, workspace Start/Stop/Restart lifecycle, runtime schedule policy editing while disabled, auth and MCP dialogs, Pi auth selection, Google connections, embedded Agent/Chrome/Preview surfaces, and a broad blank-workspace smoke case. High-cost or externally mutating cases declare `requires` blocks and should be curated before running.

Guardrails:

- Use fixed scenario manifests checked into the repo. Do not let the model invent target URLs, credentials, cleanup actions, or pass/fail criteria.
- Run against a known base URL, seeded test accounts, seeded workspaces, and isolated temporary session names.
- Give the model read-only observation tasks by default. Require explicit tool allow-lists for browser clicks, form fills, terminal input, or API calls.
- Set timeouts, step limits, and token budgets per scenario.
- Prefer structured JSON results with `scenarioId`, `status`, `observations`, `evidence`, and `failureReason` over free-form prose.
- Treat model output as a triage signal, not as the only assertion. Pair it with deterministic checks such as HTTP status, DOM selectors, screenshot existence, console error counts, and API response shapes.
- Always upload artifacts: prompt, model version, scenario manifest, browser trace, screenshots, console logs, network errors, terminal transcript, and structured result JSON.
- Include cleanup scenarios or deterministic post-run cleanup scripts for all created workspaces, sessions, branches, and pull requests.

Commit-time LLM checks should be opt-in and local. Chrome DevTools-assisted QA cases should not run during ordinary implementation or handoff unless the user asks for them. Nightly LLM checks may run automatically only after artifacts, credentials, and cleanup are proven reliable and a workflow has been explicitly added for that purpose.

## Related Docs

- [Wiki update protocol](./wiki-update-protocol.md)
- [Deployment](./deployment.md)
- [Subsystem map](./subsystem-map.md)
