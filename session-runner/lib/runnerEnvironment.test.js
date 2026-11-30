"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {spawnSync} = require("node:child_process");
const test = require("node:test");
const {
  applyMapacheToolPath,
  createWorkspaceProcessEnvironment,
  configureHomeAlias,
  isolateRunnerGoogleCredentials,
  prependPathEntries,
} = require("./runnerEnvironment");

test("runner control plane ignores workspace Google credentials", () => {
  const env = {
    FIREBASE_PROJECT_ID: "test-project",
    GOOGLE_APPLICATION_CREDENTIALS: "/workspace/.gcloud/account.json",
  };

  const isolated = isolateRunnerGoogleCredentials(env);

  assert.deepEqual(isolated, {
    workspaceGoogleApplicationCredentials: "/workspace/.gcloud/account.json",
  });
  assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
  assert.equal(env.FIREBASE_PROJECT_ID, "test-project");
});

test("workspace child environment receives the preserved credential path", () => {
  const baseEnv = {FIREBASE_PROJECT_ID: "test-project"};
  const childEnv = createWorkspaceProcessEnvironment({
    workspaceGoogleApplicationCredentials: "/workspace/.gcloud/account.json",
  }, baseEnv);

  assert.equal(childEnv.GOOGLE_APPLICATION_CREDENTIALS, "/workspace/.gcloud/account.json");
  assert.equal(baseEnv.GOOGLE_APPLICATION_CREDENTIALS, undefined);
});

test("private and retained runners keep HOME stable across writes and restarts", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapache-home-"));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  for (const mode of ["isPrivateRuntime", "retainedDiskMode", "remoteGuestMode"]) {
    const homeDir = path.join(root, "workspace", mode);
    const alias = path.join(root, mode);
    const config = {[mode]: true, homeDir};
    await fs.mkdir(homeDir, {recursive: true});
    await fs.writeFile(path.join(homeDir, ".existing"), "before");
    configureHomeAlias(config, alias);
    configureHomeAlias(config, alias);
    const env = createWorkspaceProcessEnvironment(config);
    assert.equal(env.HOME, alias);
    const child = spawnSync("sh", ["-c", "cd ~ && cat .existing && printenv PWD > .updated"], {env});
    assert.equal(child.status, 0);
    assert.equal(child.stdout.toString(), "before");
    assert.equal(await fs.readFile(path.join(homeDir, ".updated"), "utf8"), `${alias}\n`);
    assert.throws(() => configureHomeAlias({...config, homeDir: root}, alias));
    assert.equal(await fs.readlink(alias), homeDir);
  }
});

test("only remote guests accept a real home alias with the durable directory's identity", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapache-mounted-home-"));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const alias = path.join(root, "home");
  const durableRoot = path.join(root, "durable");
  const homeDir = path.join(durableRoot, "home");
  await fs.mkdir(alias);
  // Reach the same inode through another path without requiring mount privileges.
  await fs.symlink(root, durableRoot);

  const config = {retainedDiskMode: true, remoteGuestMode: true, homeDir};
  configureHomeAlias(config, alias);
  configureHomeAlias(config, alias);
  assert.equal(createWorkspaceProcessEnvironment(config).HOME, alias);
  assert.ok((await fs.lstat(alias)).isDirectory());

  const gcpConfig = {retainedDiskMode: true, homeDir};
  assert.throws(() => configureHomeAlias(gcpConfig, alias), {code: "EINVAL"});
  assert.equal(gcpConfig.workspaceProcessHome, undefined);
});

test("remote guests reject an unrelated real home directory", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapache-unrelated-home-"));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const alias = path.join(root, "home");
  const homeDir = path.join(root, "durable-home");
  await fs.mkdir(alias);
  await fs.mkdir(homeDir);

  const config = {retainedDiskMode: true, remoteGuestMode: true, homeDir};
  assert.throws(() => configureHomeAlias(config, alias), {code: "EEXIST"});
  assert.equal(config.workspaceProcessHome, undefined);
  assert.ok((await fs.lstat(alias)).isDirectory());
});

test("private runtime child environment moves HOME and XDG state out of the worktree", () => {
  const childEnv = createWorkspaceProcessEnvironment({
    isPrivateRuntime: true,
    homeDir: "/var/lib/mapache/runtimes/run-1/home",
    privateRuntimeRoot: "/var/lib/mapache/runtimes/run-1",
    workspaceGoogleApplicationCredentials: "",
  }, {HOME: "/root", XDG_CONFIG_HOME: "/root/.config"});

  assert.equal(childEnv.HOME, "/var/lib/mapache/runtimes/run-1/home");
  assert.equal(childEnv.MAPACHE_HOME_DIR, childEnv.HOME);
  assert.equal(childEnv.XDG_CONFIG_HOME, "/var/lib/mapache/runtimes/run-1/home/.config");
  assert.equal(childEnv.XDG_CACHE_HOME, "/var/lib/mapache/runtimes/run-1/cache");
  assert.equal(childEnv.XDG_STATE_HOME, "/var/lib/mapache/runtimes/run-1/state");
  assert.equal(childEnv.TMPDIR, "/var/lib/mapache/runtimes/run-1/tmp");
});

test("shared worktree child environment exposes private Git metadata consistently", () => {
  const childEnv = createWorkspaceProcessEnvironment({
    isPrivateRuntime: true,
    homeDir: "/var/lib/mapache/runtimes/session-1/home",
    privateGitDir: "/var/lib/mapache/git/repository",
    privateRuntimeRoot: "/var/lib/mapache/runtimes/session-1",
    workspaceDir: "/workspace",
    workspaceStorageMode: "shared-gcsfuse-v1",
    workspaceGoogleApplicationCredentials: "",
  }, {});

  assert.equal(childEnv.GIT_DIR, "/var/lib/mapache/git/repository");
  assert.equal(childEnv.GIT_WORK_TREE, "/workspace");
});

test("tool PATH is deterministic, idempotent, and preserves existing system entries", () => {
  assert.equal(
      prependPathEntries("/usr/bin:/workspace/.local/bin:/usr/local/bin", ["/workspace/.local/bin", "/root/.local/bin"]),
      "/workspace/.local/bin:/root/.local/bin:/usr/bin:/usr/local/bin",
  );

  const env = {PATH: "/usr/bin:/bin"};
  applyMapacheToolPath({
    workspaceDir: "/workspace",
    workspaceLocalBinDir: "/workspace/.local/bin",
    userLocalBinDir: "/root/.local/bin",
  }, env);
  assert.equal(env.PATH, "/workspace/.local/bin:/root/.local/bin:/usr/bin:/bin");
  assert.equal(env.MAPACHE_WORKSPACE_BIN_DIR, "/workspace/.local/bin");
  assert.equal(env.MAPACHE_USER_BIN_DIR, "/root/.local/bin");
});

test("every workspace child receives both install locations", () => {
  const childEnv = createWorkspaceProcessEnvironment({
    workspaceDir: "/workspace",
    workspaceLocalBinDir: "/workspace/.local/bin",
    userLocalBinDir: "/root/.local/bin",
    workspaceGoogleApplicationCredentials: "",
  }, {PATH: "/usr/bin"});

  assert.equal(childEnv.PATH, "/workspace/.local/bin:/root/.local/bin:/usr/bin");
});

test("a fresh child resolves an executable from the workspace install directory", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mapache-tool-path-"));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const workspaceBinDir = path.join(root, "workspace", ".local", "bin");
  await fs.mkdir(workspaceBinDir, {recursive: true});
  const executable = path.join(workspaceBinDir, "mapache-test-tool");
  await fs.writeFile(executable, "#!/bin/sh\nprintf 'tool-ok\\n'\n");
  await fs.chmod(executable, 0o755);

  const childEnv = createWorkspaceProcessEnvironment({
    workspaceDir: path.join(root, "workspace"),
    workspaceLocalBinDir: workspaceBinDir,
    userLocalBinDir: path.join(root, "user", ".local", "bin"),
    workspaceGoogleApplicationCredentials: "",
  }, {PATH: "/usr/bin:/bin"});
  const result = spawnSync("sh", ["-c", "command -v mapache-test-tool && mapache-test-tool"], {
    encoding: "utf8",
    env: childEnv,
  });

  assert.equal(result.status, 0);
  assert.equal(result.stdout, `${executable}\ntool-ok\n`);
});
