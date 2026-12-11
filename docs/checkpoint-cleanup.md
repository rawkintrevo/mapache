# Checkpoint cleanup and recovery operations

## Purpose

This runbook records the owner-authorized December 11, 2026 cleanup in
`pi-agents-cloud`. It is a bounded operational action, not recurring checkpoint
garbage collection. Private object inventories and recovery metadata must remain
outside the repository.

The owner has migrated new work to another tool running on VMs elsewhere.
This deployment is a migration archive retained for extracting old data, not
an active service expected to receive new workloads. Prioritize preservation
and manual extraction access during teardown; do not restore automatic workers
or add scaling and recurring retention infrastructure for anticipated growth.

## Why storage grows

`session-runner/lib/agentCheckpointScheduler.js` schedules agent captures every
60 seconds by default, independently of user turns. Its workspace timer defaults
to 30 seconds. `session-runner/lib/agentCheckpoint.service.js` uploads immutable
captures and advances Firestore pointers without pruning previous captures.
Agent captures can repeatedly copy unchanged conversation history. Workspace
captures can also refer to shared large-file objects or bundles; do not infer
deletion safety from folder age alone.

## Protected state and cleanup scope

Before deletion, inspect workspace/session checkpoint pointers, source
checkpoints, automation input manifests, and historical context snapshot
references. The December audit scanned 694 documents across the top-level
collection groups and the session/automation/request/run collection groups,
and found 231 checkpoint references. It verified 166 readable manifests.
For references carrying SHA-256, verify that checksum; historical path-only
references require a readable, parseable manifest and validation against its
Cloud Storage checksum.

Resolve manifest entries, including bundle objects and shared large files.
Verify that each retained object exists with its expected size; pin its Storage
generation and checksum metadata before changing holds. This is metadata and
manifest verification, not an end-to-end runner restore test.

The selected set covers 18 workspace namespaces, 806 existing agent/workspace
checkpoint generation prefixes, and 29,735 retained objects totaling
6,294,013,377 bytes. Four shared objects lie outside the selected generation
prefixes. Exclude the complete workspace namespace when a referenced manifest
or required object is missing or invalid. Twelve namespaces are excluded.
Unrecognized layouts, unreferenced workspace namespaces, shared large-file
namespaces, uploads, browser profiles, normal workspace data, and other buckets
are outside this cleanup.

The deletion mechanism is:

1. Apply `temporaryHold: true` to all 29,731 retained objects inside the selected
   generation prefixes, using generation and metageneration preconditions.
   Save original metadata and independently read back every hold. Keep prior
   holds intact. Abort before installing a deletion rule if verification fails.
2. Re-read checkpoint references and confirm no worker is writing. If references
   changed, rebuild the plan before proceeding.
3. Apply a bucket lifecycle `Delete` rule with `isLive: true`, an explicit list
   of the 806 existing generation prefixes (each ending in `/`), and the fixed
   `createdBefore: 2026-12-12` cutoff. Never substitute the bucket root, a whole
   workspace prefix, or a rolling age rule. New runtime generations are outside
   this finite prefix list; objects created on or after the cutoff are excluded.
4. Verify the bucket policy, seven-day soft-delete policy, retained holds, and
   continued absence of session workers. Observe lifecycle processing and
   storage metrics separately from policy installation.

Cloud Storage lifecycle processing is asynchronous. Installing the rule does
not prove that all obsolete objects have been removed. Soft-deleted objects
continue to incur storage charges for their retention period; the existing
604,800-second recovery window is preserved. Do not disable soft delete to
accelerate savings without separate owner authorization.

No Storage Intelligence subscription is required for this lifecycle approach.
Do not enroll this high-object-count bucket in a paid plan merely to run a
bulk deletion job.

## Recovery and hold removal

The rule was installed and read back successfully on December 11, 2026, after
all 29,731 holds were verified and the reference scan was repeated unchanged.
This records policy installation; reclaimed storage has not yet been measured.

Holds allow reads and restores but prevent deletion or replacement. The retained
checkpoint objects are immutable; future captures use new names. Explicit
workspace deletion can fail while its retained checkpoint objects have holds.

**Never release protected holds while the matching lifecycle deletion rule
remains effective.** To end cleanup, remove only this operation's lifecycle
rule, verify the resulting bucket configuration, and allow at least 24 hours
for the old configuration to stop taking effect. Only then remove holds that
this operation added, using the saved original metadata and generation
preconditions. Preserve pre-existing holds. Recheck current references before
any subsequent cleanup.

If recovery is needed, first stop/remove the cleanup rule, retain the holds,
identify the exact soft-deleted object generations from operation evidence,
restore them within the seven-day window, and verify the manifest/dependencies
before restarting a worker. Do not restart periodic writers merely to inspect
the retained data.

The private operation evidence is stored on the operator workstation at
`/home/rawkintrevo/mapache-storage-cleanup-20261211/`: `plan.json`,
`references-before.json`, `retained-objects.json`, `excluded-namespaces.json`,
per-batch original/verified hold metadata, and the lifecycle configuration.
Do not publish those inventories in GitHub.

## Manual recovery control plane

At the owner's request, Compute Engine instances and managed session Cloud Run
services were deleted while workspace storage and disks were retained. Cloud
Scheduler jobs and automation provisioning/reconciliation functions were
removed. All five repository GitHub Actions workflows were disabled.

Only `api`, `provisionQueuedSession`, `resizeQueuedSession`, `googleMcpToken`,
and `githubAutomationToken` were redeployed for manual Cloud Run recovery.
They use `mapache-api@pi-agents-cloud.iam.gserviceaccount.com` and zero minimum
instances. The Firestore provisioner/resize triggers service explicit session
operations; no scheduled dispatcher was restored. This does not restore the
remote VM gateway or its lifecycle worker, and is not a new application-wide
maintenance-mode feature.

A manually started Cloud Run runner still uses the existing checkpoint timers.
This cleanup does not fix repeated uploads or prevent future storage growth
while a runner is active. Stop extraction workers when finished. Do not run a
full Functions deployment or re-enable production CI without an explicit
decision to restore the automatic control plane.

## References

- [Runtime containers](./runtime-containers.md)
- [Deployment](./deployment.md)
- [Object Lifecycle Management](https://docs.cloud.google.com/storage/docs/lifecycle)
- [Object holds](https://docs.cloud.google.com/storage/docs/object-holds)
- [Soft delete](https://docs.cloud.google.com/storage/docs/soft-delete)
