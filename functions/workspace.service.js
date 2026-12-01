"use strict";
const logger = require("firebase-functions/logger");
const {
  admin,
  db,
} = require("./backendContext");
const {
  DEFAULT_BUCKET,
  INTERNAL_STORAGE_DIR,
} = require("./backendConfig");
const {
  cleanName,
  httpError,
  normalizeStoragePrefix,
  serialize,
  slugify,
  sortByUpdatedAtDesc,
  timestampMillis,
  toClientDoc,
  userPath,
} = require("./backendUtils.helpers");
const {normalizeEnvMap} = require("./env.helpers");
const {
  normalizeMcpConfigPayload,
  normalizeStoredMcpConfig,
} = require("./mcpConfig.helpers");
const {AGENT_UI_VERSION} = require("./agentRuntime.helpers");
const {isMainRuntime} = require("./runtimePaths.helpers");
const {isRemoteVmAdmissionEnabled} = require("./remoteVmAdmission.helpers");
const {guestResources, workspaceResources, checkCapacity} = require("./remoteVmResources.helpers");
const {normalizeSessionResources} = require("./sessionResources.helpers");
const {
  COMPUTE_ENGINE_BACKEND,
  REMOTE_LIBVIRT_BACKEND,
  createRuntimeDescriptor,
} = require("./runtimeProvider.helpers");

const ACTIVE_SESSION_STATUSES = new Set([
  "running",
  "ready",
  "provisioning",
  "queued",
  "restarting",
  "resizing",
  "needs_service",
  "stopping",
]);

function createWorkspaceService(dependencies = {}) {
  return {
    createWorkspace: (uid, payload) => createWorkspace(uid, payload, dependencies),
    deleteWorkspace: (uid, workspaceId) => deleteWorkspace(uid, workspaceId, dependencies),
    getWorkspaceMcpConfig,
    listWorkspaces: (uid) => listWorkspaces(uid, dependencies),
    prepareWorkspaceStorageMigration: (uid, workspaceId) => dependencies.workspaceStorageMigrationService.prepare(uid, workspaceId),
    renameWorkspace: (uid, workspaceId, payload) => renameWorkspace(uid, workspaceId, payload, dependencies),
    saveWorkspaceMcpConfig,
  };
}

async function listWorkspaces(uid, dependencies = {}) {
  const workspaceDb = dependencies.db || db;
  const workspaceAdmin = dependencies.admin || admin;
  const snap = await workspaceDb.collection("workspaces")
      .where("ownerUid", "==", uid)
      .get();
  const workspaces = await Promise.all(snap.docs.filter((doc) => !isWorkspaceDeleted(doc.data() || {})).map((doc) =>
    ensureCanonicalSession(uid, doc, {db: workspaceDb, admin: workspaceAdmin}),
  ));
  return workspaces.map(serializeWorkspaceForClient).sort(sortByUpdatedAtDesc);
}

async function renameWorkspace(uid, workspaceId, payload, dependencies = {}) {
  const workspaceDb = dependencies.db || db;
  const workspaceAdmin = dependencies.admin || admin;
  const workspaceRef = workspaceDb.collection("workspaces").doc(workspaceId);
  const workspaceSnap = await workspaceRef.get();
  if (!workspaceSnap.exists) throw httpError(404, "workspace_not_found");
  let workspace = workspaceSnap.data() || {};
  if (workspace.ownerUid !== uid) throw httpError(403, "workspace_forbidden");
  assertWorkspaceMutable(workspace);

  const name = cleanName(payload && payload.name);
  if (!name) throw httpError(400, "invalid_workspace_name");
  const update = {
    name,
    updatedAt: workspaceAdmin.firestore.FieldValue.serverTimestamp(),
  };
  if (payload && Object.prototype.hasOwnProperty.call(payload, "resources")) {
    if (workspace.runtimeProvider?.backend === REMOTE_LIBVIRT_BACKEND || workspace.source?.type === REMOTE_LIBVIRT_BACKEND) {
      const desired = guestResources(payload.resources);
      await workspaceDb.runTransaction(async (tx) => {
        const current = (await tx.get(workspaceRef)).data();
        if (current?.ownerUid !== uid) throw httpError(403, "workspace_forbidden");
        assertWorkspaceMutable(current);
        await checkRemoteHostCapacity(tx, workspaceDb, uid, current.runtimeProvider?.hostId || current.source.hostId, desired, workspaceId);
        tx.update(workspaceRef, {...update, resources: workspaceResources(desired)});
      });
      return serializeWorkspaceForClient(toClientDoc(await workspaceRef.get()));
    }
    try {
      update.resources = normalizeSessionResources(payload.resources || {});
    } catch (error) {
      if (error && error.code === "invalid_session_resources") {
        throw httpError(400, error.code, error);
      }
      throw error;
    }
    workspace = await ensureCanonicalSession(uid, workspaceSnap, {
      db: workspaceDb,
      admin: workspaceAdmin,
    });
    await updateCanonicalSessionResources(workspaceRef, workspace, update.resources, workspaceAdmin);
  }
  await workspaceRef.update(update);
  return serializeWorkspaceForClient(toClientDoc(await workspaceRef.get()));
}

async function updateCanonicalSessionResources(workspaceRef, workspace, resources, workspaceAdmin) {
  const canonicalSessionId = workspace.canonicalSessionId;
  if (!canonicalSessionId || typeof workspaceRef.collection !== "function") return;
  const sessionRef = workspaceRef.collection("sessions").doc(canonicalSessionId);
  const sessionSnap = await sessionRef.get();
  if (!sessionSnap.exists) return;
  if (["queued", "running"].includes(sessionSnap.data()?.resizeOperationState)) return;
  const status = String(sessionSnap.data()?.status || "").toLowerCase();
  if (["running", "ready"].includes(status)) return;
  await sessionRef.update({
    resources,
    updatedAt: workspaceAdmin.firestore.FieldValue.serverTimestamp(),
  });
}

async function getWorkspaceMcpConfig(uid, workspaceId) {
  const workspace = await requireWorkspace(uid, workspaceId);
  return normalizeStoredMcpConfig(workspace.mcpConfig || {});
}

async function saveWorkspaceMcpConfig(uid, workspaceId, payload) {
  const workspaceRef = db.collection("workspaces").doc(workspaceId);
  const workspaceSnap = await workspaceRef.get();
  if (!workspaceSnap.exists) throw httpError(404, "workspace_not_found");
  const workspace = workspaceSnap.data() || {};
  if (workspace.ownerUid !== uid) throw httpError(403, "workspace_forbidden");
  assertWorkspaceMutable(workspace);

  const mcpConfig = normalizeMcpConfigPayload(payload);
  await workspaceRef.update({
    mcpConfig,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
  return mcpConfig;
}

async function deleteWorkspace(uid, workspaceId, dependencies = {}) {
  if (typeof dependencies.workspaceAutomationDeletionService?.deleteWorkspace === "function") {
    return dependencies.workspaceAutomationDeletionService.deleteWorkspace(uid, workspaceId);
  }
  throw httpError(503, "workspace_deletion_unavailable");
}

async function createWorkspace(uid, payload, dependencies = {}) {
  payload = payload || {};
  const workspaceDb = dependencies.db || db;
  const workspaceAdmin = dependencies.admin || admin;
  const now = workspaceAdmin.firestore.FieldValue.serverTimestamp();
  const name = cleanName(payload.name || "Default workspace");
  const bucket = cleanName(payload.bucket || DEFAULT_BUCKET);
  const source = await normalizeWorkspaceSourcePayload(uid, payload, dependencies);
  let resources;
  try {
    resources = source.type === REMOTE_LIBVIRT_BACKEND ? workspaceResources(guestResources(payload.resources)) : normalizeSessionResources(payload.resources || payload);
  } catch (error) {
    if (error && error.code === "invalid_session_resources") {
      throw httpError(400, error.code, error);
    }
    throw error;
  }
  const storagePrefix = `workspaces/${uid}/${slugify(name)}`;
  const publicSource = {...source};
  const doc = {
    ownerUid: uid,
    agentUiVersion: AGENT_UI_VERSION,
    userPath: userPath(uid),
    name,
    bucket,
    source: publicSource.type === "blank" ? {
      type: "blank",
      status: "ready",
      statusMessage: null,
      resolvedBranch: null,
      resolvedCommit: null,
    } : {
      ...publicSource,
      status: "pending",
      statusMessage: null,
      resolvedBranch: null,
      resolvedCommit: null,
    },
    syncPolicy: normalizeWorkspaceSyncPolicy(source),
    homePolicy: normalizeWorkspaceHomePolicy({bucket, storagePrefix}, payload.homePolicy || payload.home),
    env: normalizeEnvMap(payload.env, {
      errorCode: "invalid_workspace_env",
      invalidNameErrorCode: "invalid_workspace_env_name",
      reservedNameErrorCode: "reserved_workspace_env_name",
    }),
    environmentEntryIds: Array.isArray(payload.environmentEntryIds) ? [...new Set(payload.environmentEntryIds.map((id) => String(id || "").trim()).filter(Boolean))] : [],
    resources,
    canonicalSessionId: null,
    mcpConfig: normalizeMcpConfigPayload(payload.mcpConfig || {}),
    storagePrefix,
    createdAt: now,
    updatedAt: now,
  };
  const useComputeEngine = source.type !== REMOTE_LIBVIRT_BACKEND && dependencies.runtimeProviderEnabled?.() === true;
  if (source.type === REMOTE_LIBVIRT_BACKEND) {
    doc.runtimeBackend = REMOTE_LIBVIRT_BACKEND;
    doc.runtimeProviderVersion = 1;
  } else if (useComputeEngine) {
    doc.runtimeBackend = COMPUTE_ENGINE_BACKEND;
    doc.runtimeProviderVersion = 1;
  }
  if (source.type === REMOTE_LIBVIRT_BACKEND) {
    const ref = workspaceDb.collection("workspaces").doc();
    const desired = guestResources(resources);
    doc.runtimeProvider = createRuntimeDescriptor({backend: REMOTE_LIBVIRT_BACKEND, workspaceId: ref.id,
      ownerUid: uid, hostId: source.hostId, guestResources: desired, region: process.env.SESSION_REGION || "us-central1",
      guestImageName: "mapache-remote-guest", guestImageRelease: source.guestImageRelease,
      guestImageVersion: source.guestImageVersion, guestImageSha256: source.guestImageSha256,
      gateway: runtimeGatewayPayload(dependencies.runtimeGatewayBaseUrl?.())});
    await workspaceDb.runTransaction(async (tx) => {
      await checkRemoteHostCapacity(tx, workspaceDb, uid, source.hostId, desired);
      tx.set(ref, doc);
    });
    return toClientDoc(await ref.get());
  }
  const ref = await workspaceDb.collection("workspaces").add(doc);
  if (useComputeEngine) {
    await ref.update({runtimeProvider: createRuntimeDescriptor({
      backend: COMPUTE_ENGINE_BACKEND,
      workspaceId: ref.id,
      ownerUid: uid,
      region: process.env.SESSION_REGION || "us-central1",
      gateway: runtimeGatewayPayload(dependencies.runtimeGatewayBaseUrl?.()),
    })});
  }
  const snap = await ref.get();
  return toClientDoc(snap);
}

async function checkRemoteHostCapacity(tx, db, uid, hostId, resources, workspaceId) {
  const host = (await tx.get(db.collection("remoteHosts").doc(hostId))).data();
  if (host?.ownerUid !== uid || host.deletedAt) throw httpError(404, "remote_host_not_found");
  if (!workspaceId && (!host.ready || host.status !== "ready")) throw httpError(409, "remote_host_not_ready");
  checkCapacity(host, resources, workspaceId);
}

function runtimeGatewayPayload(value) {
  const baseUrl = String(value || process.env.VM_RUNTIME_GATEWAY_BASE_URL || "").trim();
  return baseUrl ? {baseUrl} : null;
}

async function normalizeWorkspaceSourcePayload(uid, payload, dependencies = {}) {
  let source = payload && Object.prototype.hasOwnProperty.call(payload, "source") ? payload.source : undefined;
  if (source === undefined || source === null || source === "") {
    return {type: "blank"};
  }
  if (typeof source === "string") {
    const sourceType = cleanName(source).toLowerCase();
    if (!sourceType || sourceType === "blank") {
      return {type: "blank"};
    }
    source = {
      type: sourceType,
      repoUrl: payload && (payload.repoUrl || payload.url),
      requestedBranch: payload && (payload.requestedBranch || payload.branch),
      requestedCommit: payload && (payload.requestedCommit || payload.commit),
    };
  }
  if (typeof source !== "object" || Array.isArray(source)) {
    throw httpError(400, "invalid_workspace_source");
  }

  const rawType = source.type == null ? (source.repoUrl || source.url ? "github" : "") : source.type;
  const type = cleanName(rawType).toLowerCase();
  if (!type) {
    throw httpError(400, "invalid_workspace_source_type");
  }
  if (type === "blank") {
    return {type: "blank"};
  }
  if (type === "ssh" || type === "dev-machine" || type === "dev-machine-backed") {
    throw httpError(400, "unsupported_workspace_source_type");
  }
  if (["remote-vm", "remote-libvirt", REMOTE_LIBVIRT_BACKEND].includes(type)) {
    if (!isRemoteVmAdmissionEnabled(dependencies.env || process.env)) {
      throw httpError(409, "remote_vm_admission_disabled");
    }
    const hostId = cleanName(source.hostId || payload.hostId || "");
    if (!hostId) throw httpError(400, "remote_host_required");
    if (typeof dependencies.remoteHostService?.getRemoteHost !== "function") {
      throw httpError(503, "remote_host_service_unavailable");
    }
    const host = await dependencies.remoteHostService.getRemoteHost(uid, hostId);
    if (!host || (host.ready !== true && host.status !== "ready")) {
      throw httpError(409, "remote_host_not_ready");
    }
    if (host.guestImageSelectionSupported !== true || host.guestImageName !== "mapache-remote-guest") {
      throw httpError(409, "remote_vm_helper_update_required");
    }
    const images = Array.isArray(host.guestImages) ? host.guestImages : [];
    const requestedRelease = String(source.guestImageRelease || "").trim();
    if (requestedRelease && !/^v[0-9]+$/.test(requestedRelease)) throw httpError(400, "remote_vm_image_release_invalid");
    const image = requestedRelease ? images.find((entry) => entry.releaseTag === requestedRelease) :
      images.find((entry) => entry.releaseTag === host.guestImageStableRelease);
    if (!image || image.selectable !== true || image.capabilities?.terminal !== true ||
        image.capabilities?.chrome !== true || image.capabilities?.npm !== true) {
      throw httpError(400, "remote_vm_image_release_invalid");
    }
    if (image.available !== true || !/^[0-9a-f]{64}$/.test(String(image.imageSha256 || ""))) {
      throw httpError(409, "remote_vm_image_release_unavailable");
    }
    return {type: REMOTE_LIBVIRT_BACKEND, hostId, guestImageRelease: image.releaseTag,
      guestImageVersion: image.imageVersion, guestImageSha256: image.imageSha256};
  }
  if (type !== "github") {
    throw httpError(400, "unsupported_workspace_source_type");
  }

  const requestedBranch = cleanName(source.requestedBranch || source.branch || "");
  const requestedCommit = cleanName(source.requestedCommit || source.commit || "");
  if (requestedCommit && !/^[0-9a-f]{7,40}$/i.test(requestedCommit)) {
    throw httpError(400, "invalid_workspace_source_commit");
  }

  const isConnectedGithubSourcePayload = dependencies.isConnectedGithubSourcePayload || (() => false);
  if (isConnectedGithubSourcePayload(source)) {
    return dependencies.normalizeConnectedGithubSourcePayload(uid, source, {
      requestedBranch,
      requestedCommit,
    });
  }

  const repoUrl = normalizePublicGitHubRepoUrl(source.repoUrl || source.url || "");
  const {owner, repo, cloneUrl} = parsePublicGitHubRepoUrl(repoUrl);
  return {
    type: "github",
    mode: "public",
    repoUrl: cloneUrl,
    owner,
    repo,
    requestedBranch: requestedBranch || null,
    requestedCommit: requestedCommit || null,
    visibility: "public",
  };
}

function normalizeWorkspaceSyncPolicy(source) {
  if (!source || source.type !== "github") {
    return {
      mode: "blank",
      exclude: [],
    };
  }

  return {
    mode: "github-cache",
    exclude: [
      ".git/",
      "node_modules/",
      "dist/",
      "build/",
      ".next/",
      ".mapache-internal/",
    ],
  };
}

function normalizeWorkspaceHomePolicy(workspace, value = {}) {
  if (value == null || value === "") value = {};
  if (typeof value !== "object" || Array.isArray(value)) {
    throw httpError(400, "invalid_workspace_home_policy");
  }
  const mode = cleanName(value.mode || "persistent").toLowerCase();
  if (!["persistent", "ephemeral"].includes(mode)) {
    throw httpError(400, "unsupported_workspace_home_mode");
  }
  const path = normalizeHomePath(value.path || "/root");
  const bucket = cleanName(value.bucket || workspace.bucket || DEFAULT_BUCKET);
  const storagePrefix = normalizeStoragePrefix(
      value.storagePrefix ||
      `${workspace.storagePrefix}/${INTERNAL_STORAGE_DIR}/home`,
  );
  return {
    mode,
    path,
    bucket,
    storagePrefix: mode === "persistent" ? storagePrefix : "",
    archiveName: cleanName(value.archiveName || "home.tar.gz") || "home.tar.gz",
  };
}

function normalizeHomePath(value) {
  const path = cleanName(value || "/root");
  if (!path.startsWith("/") || path.includes("\0") || path.includes("..")) {
    throw httpError(400, "invalid_workspace_home_path");
  }
  return path.replace(/\/+$/, "") || "/root";
}

function normalizePublicGitHubRepoUrl(value) {
  if (typeof value !== "string" && typeof value !== "number") {
    throw httpError(400, "missing_github_repo_url");
  }
  return String(value).trim();
}

function parsePublicGitHubRepoUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch (error) {
    throw httpError(400, "invalid_github_repo_url", error);
  }

  if (url.protocol !== "https:") {
    throw httpError(400, "github_repo_url_must_use_https");
  }
  if (url.username || url.password) {
    throw httpError(400, "github_repo_url_must_not_include_credentials");
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  if (host !== "github.com") {
    throw httpError(400, "unsupported_github_repo_host");
  }
  if (url.search || url.hash) {
    throw httpError(400, "invalid_github_repo_url");
  }

  const parts = url.pathname.split("/").filter(Boolean);
  if (parts.length !== 2) {
    throw httpError(400, "invalid_github_repo_url");
  }

  let owner;
  let repoPath;
  try {
    owner = decodeURIComponent(parts[0]).trim();
    repoPath = decodeURIComponent(parts[1]).trim();
  } catch (error) {
    throw httpError(400, "invalid_github_repo_url", error);
  }
  const repo = repoPath.endsWith(".git") ? repoPath.slice(0, -4) : repoPath;
  if (!owner || !repo) {
    throw httpError(400, "invalid_github_repo_url");
  }
  if (owner.includes("/") || repo.includes("/")) {
    throw httpError(400, "invalid_github_repo_url");
  }

  return {
    owner,
    repo,
    cloneUrl: `https://github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}.git`,
  };
}

async function deleteWorkspaceStorageIfUnshared(uid, workspace, dependencies = {}) {
  const workspaceDb = dependencies.db || db;
  const workspaceAdmin = dependencies.admin || admin;
  const bucketName = workspace.bucket || DEFAULT_BUCKET;
  const prefix = normalizeStoragePrefix(workspace.storagePrefix || "");
  if (!bucketName || !prefix) return;

  const sameOwnerSnap = await workspaceDb.collection("workspaces")
      .where("ownerUid", "==", uid)
      .get();
  const shared = sameOwnerSnap.docs.some((doc) => {
    if (doc.id === workspace.id) return false;
    const data = doc.data() || {};
    return (data.bucket || DEFAULT_BUCKET) === bucketName && normalizeStoragePrefix(data.storagePrefix || "") === prefix;
  });
  if (shared) {
    logger.warn("skipping shared workspace storage deletion", {workspaceId: workspace.id, bucketName, prefix});
    return;
  }

  await workspaceAdmin.storage().bucket(bucketName).deleteFiles({prefix: `${prefix}/`});
}

function serializeWorkspaceForClient(value) {
  const serialized = serialize(value);
  if (!serialized || typeof serialized !== "object" || Array.isArray(serialized)) return serialized;
  if (serialized.sharedStorage) {
    serialized.sharedStorage = {
      configured: Boolean(serialized.sharedStorage.bucketName),
      state: serialized.sharedStorage.state || serialized.sharedStorageState || "legacy",
      errorCode: serialized.sharedStorage.errorCode || serialized.sharedStorageErrorCode || null,
    };
  }
  if (serialized.machineConfig) {
    const config = serialized.machineConfig;
    const desired = config.desired && typeof config.desired === "object" ? config.desired : {};
    serialized.machineConfig = {
      version: Number(config.version) || 1,
      desiredVersion: Number(config.desiredVersion) || 0,
      appliedVersion: Number(config.appliedVersion) || 0,
      state: config.state || "applied",
      desired: {
        description: typeof desired.description === "string" ? desired.description : "",
        resources: desired.resources || null,
        diskSizeGb: desired.diskSizeGb != null && Number.isSafeInteger(Number(desired.diskSizeGb)) ? Number(desired.diskSizeGb) : null,
        idleStopMinutes: desired.idleStopMinutes ?? null,
        piAuthEntryId: desired.piAuthEntryId || null,
        environmentEntryIds: Array.isArray(desired.environmentEntryIds) ? desired.environmentEntryIds : [],
        googleConnectionId: desired.googleConnectionId || null,
        gatewayId: desired.gatewayId || null,
      },
      pending: Number(config.desiredVersion) !== Number(config.appliedVersion),
    };
  }
  delete serialized.sharedStorageOperationId;
  return serialized;
}

async function requireWorkspace(uid, workspaceId) {
  const snap = await db.collection("workspaces").doc(workspaceId).get();
  if (!snap.exists) throw httpError(404, "workspace_not_found");
  const data = snap.data();
  if (data.ownerUid !== uid) throw httpError(403, "workspace_forbidden");
  assertWorkspaceMutable(data);
  return {id: snap.id, ...data};
}

function isWorkspaceDeleted(workspace = {}) {
  return workspace.deleted === true || ["deleting", "deleted"].includes(
      String(workspace.lifecycle || workspace.status || "").trim().toLowerCase(),
  );
}

function assertWorkspaceMutable(workspace = {}) {
  if (isWorkspaceDeleted(workspace)) throw httpError(409, "workspace_deleted");
}

async function ensureCanonicalSession(uid, workspaceDoc, dependencies = {}) {
  const workspace = {id: workspaceDoc.id, ...workspaceDoc.data()};
  if (workspace.ownerUid !== uid) throw httpError(403, "workspace_forbidden");

  const workspaceDb = dependencies.db || db;
  const workspaceAdmin = dependencies.admin || admin;
  const sessionsRef = workspaceDb.collection("workspaces").doc(workspace.id).collection("sessions");
  const sessionsSnap = await sessionsRef.get();
  const sessions = sessionsSnap.docs.map((doc) => ({id: doc.id, ref: doc.ref, ...doc.data()}));
  const mainSessions = sessions.filter(isMainRuntime);
  let canonical = workspace.canonicalSessionId ?
    mainSessions.find((session) => session.id === workspace.canonicalSessionId) : null;
  if (!canonical && mainSessions.length) {
    canonical = [...mainSessions].sort((left, right) => {
      const leftActive = ACTIVE_SESSION_STATUSES.has(String(left.status || "").toLowerCase()) ? 1 : 0;
      const rightActive = ACTIVE_SESSION_STATUSES.has(String(right.status || "").toLowerCase()) ? 1 : 0;
      if (leftActive !== rightActive) return rightActive - leftActive;
      return timestampMillis(right.updatedAt) - timestampMillis(left.updatedAt) || String(left.id).localeCompare(String(right.id));
    })[0];
  }

  if (canonical && workspace.canonicalSessionId !== canonical.id) {
    await workspaceDoc.ref.update({
      canonicalSessionId: canonical.id,
      updatedAt: workspaceAdmin.firestore.FieldValue.serverTimestamp(),
    });
    workspace.canonicalSessionId = canonical.id;
  } else if (!canonical && workspace.canonicalSessionId) {
    await workspaceDoc.ref.update({
      canonicalSessionId: null,
      updatedAt: workspaceAdmin.firestore.FieldValue.serverTimestamp(),
    });
    workspace.canonicalSessionId = null;
  }

  return workspace;
}

function workspaceSessionCollection(workspaceId) {
  return db.collection("workspaces").doc(workspaceId).collection("sessions");
}

module.exports = {
  createWorkspaceService,
  deleteWorkspaceStorageIfUnshared,
  ensureCanonicalSession,
  listWorkspaces,
  getWorkspaceMcpConfig,
  normalizePublicGitHubRepoUrl,
  normalizeWorkspaceHomePolicy,
  normalizeWorkspaceSourcePayload,
  normalizeWorkspaceSyncPolicy,
  parsePublicGitHubRepoUrl,
  requireWorkspace,
  renameWorkspace,
  saveWorkspaceMcpConfig,
  isWorkspaceDeleted,
};
