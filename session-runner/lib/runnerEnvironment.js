"use strict";

const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

function isolateRunnerGoogleCredentials(env = process.env) {
  const workspaceGoogleApplicationCredentials = String(
      env.GOOGLE_APPLICATION_CREDENTIALS || "",
  ).trim();
  delete env.GOOGLE_APPLICATION_CREDENTIALS;
  return {workspaceGoogleApplicationCredentials};
}

function configureHomeAlias(config, homeAlias = "/home/mapache") {
  const remoteGuestMode = config.remoteGuestMode === true;
  if (!config.isPrivateRuntime && !config.retainedDiskMode && !remoteGuestMode) return;
  try {
    fs.symlinkSync(config.homeDir, homeAlias);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    // Remote guests may bind-mount the durable home instead of using the image's symlink.
    const aliasStat = remoteGuestMode ? fs.lstatSync(homeAlias, {bigint: true}) : null;
    if (aliasStat?.isDirectory()) {
      const homeStat = fs.statSync(config.homeDir, {bigint: true});
      if (!homeStat.isDirectory() || aliasStat.dev !== homeStat.dev || aliasStat.ino !== homeStat.ino) {
        throw error;
      }
    } else if (fs.readlinkSync(homeAlias) !== config.homeDir) {
      throw error;
    }
  }
  config.workspaceProcessHome = homeAlias;
}

function createWorkspaceProcessEnvironment(config, baseEnv = process.env) {
  const env = {...baseEnv};
  applyMapacheToolPath(config, env);
  const credentialsPath = String(config.workspaceGoogleApplicationCredentials || "").trim();
  if (credentialsPath) env.GOOGLE_APPLICATION_CREDENTIALS = credentialsPath;
  else delete env.GOOGLE_APPLICATION_CREDENTIALS;
  if (config?.isPrivateRuntime) {
    const privateRuntimeRoot = config.privateRuntimeRoot || path.dirname(config.homeDir);
    env.HOME = config.homeDir;
    env.MAPACHE_HOME_DIR = config.homeDir;
    env.XDG_CONFIG_HOME = path.join(config.homeDir, ".config");
    env.XDG_CACHE_HOME = path.join(privateRuntimeRoot, "cache");
    env.XDG_STATE_HOME = path.join(privateRuntimeRoot, "state");
    env.TMPDIR = path.join(privateRuntimeRoot, "tmp");
  }
  if (config.workspaceProcessHome) env.HOME = config.workspaceProcessHome;
  if (config?.workspaceStorageMode === "shared-gcsfuse-v1" && config.privateGitDir) {
    env.GIT_DIR = config.privateGitDir;
    env.GIT_WORK_TREE = config.workspaceDir;
  }
  return env;
}

function applyMapacheToolPath(config = {}, env = process.env) {
  const workspaceBinDir = config.workspaceLocalBinDir ||
    path.join(config.workspaceDir || "/workspace", ".local", "bin");
  const userBinDir = config.userLocalBinDir || "/root/.local/bin";
  env.PATH = prependPathEntries(env.PATH, [workspaceBinDir, userBinDir]);
  env.MAPACHE_WORKSPACE_BIN_DIR = workspaceBinDir;
  env.MAPACHE_USER_BIN_DIR = userBinDir;
  return env;
}

function prependPathEntries(existingPath, entries) {
  const result = [];
  for (const value of [...entries, ...(String(existingPath || DEFAULT_SYSTEM_PATH).split(":"))]) {
    const entry = String(value || "").trim();
    if (!entry || result.includes(entry)) continue;
    result.push(entry);
  }
  return result.join(":");
}

module.exports = {
  applyMapacheToolPath,
  configureHomeAlias,
  createWorkspaceProcessEnvironment,
  isolateRunnerGoogleCredentials,
  prependPathEntries,
};
