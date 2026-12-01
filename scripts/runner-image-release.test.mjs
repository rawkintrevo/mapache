import test from "node:test";
import assert from "node:assert/strict";
import {
  compatibilityRunnerTag,
  immutableRunnerTag,
  normalizeSha,
  pullRequestRunnerTag,
  releaseRecord,
  runnerImagePackage,
  runnerImageReference,
} from "./runner-image-release.mjs";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const DIGEST = `sha256:${"a".repeat(64)}`;

test("immutable tags are source-addressed and omit the runner name", () => {
  assert.equal(immutableRunnerTag("gcp-runner", SHA), `sha-${SHA}`);
  assert.equal(immutableRunnerTag("remote-vm-runner", SHA), `sha-${SHA}`);
  assert.notEqual(immutableRunnerTag("gcp-runner", SHA), immutableRunnerTag("gcp-runner", `${SHA.slice(0, 39)}8`));
});

test("runner packages are stable names independent of release tags", () => {
  assert.equal(runnerImagePackage("gcp-runner"), "us-central1-docker.pkg.dev/pi-agents-cloud/pi-agents/gcp-runner");
  assert.equal(runnerImagePackage("remote-vm-runner"), "us-central1-docker.pkg.dev/pi-agents-cloud/pi-agents/remote-vm-runner");
  assert.equal(runnerImageReference("gcp-runner", "stable"), `${runnerImagePackage("gcp-runner")}:stable`);
});

test("pull request tags are unique but bounded for logs", () => {
  assert.equal(pullRequestRunnerTag("gcp-runner", 246, SHA), "pr-246-0123456789ab");
});

test("release records pin the tested digest", () => {
  assert.deepEqual(releaseRecord({variant: "gcp-runner", tag: `sha-${SHA}`, digest: DIGEST, sourceSha: SHA}), {
    schemaVersion: 1,
    imageName: runnerImagePackage("gcp-runner"),
    tag: `sha-${SHA}`,
    image: `${runnerImagePackage("gcp-runner")}:sha-${SHA}`,
    digest: DIGEST,
    immutableReference: `${runnerImagePackage("gcp-runner")}@${DIGEST}`,
    sourceCommit: SHA,
    buildUrl: null,
    resolvedInputs: null,
  });
});

test("invalid revisions fail closed", () => {
  assert.throws(() => normalizeSha("not-a-sha"), /40-character commit SHA/);
  assert.throws(() => releaseRecord({variant: "gcp-runner", tag: "stable", digest: "sha256:bad", sourceSha: SHA}), /SHA-256 digest/);
});

test("compatibility tags use the single stable channel", () => {
  assert.equal(compatibilityRunnerTag("gcp-runner"), "stable");
  assert.equal(compatibilityRunnerTag("remote-vm-runner"), "stable");
});

test("retired variants fail closed", () => {
  assert.throws(() => immutableRunnerTag("pi-chrome", SHA), /unsupported runner image variant/);
  assert.throws(() => immutableRunnerTag("codex-web", SHA), /unsupported runner image variant/);
});
