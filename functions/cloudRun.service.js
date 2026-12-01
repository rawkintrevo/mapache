"use strict";

const {buildUploadsStorageTemplate} = require("./workspaceUploads.service");

const crypto = require("node:crypto");
const {browserEgressEnvironment} = require("./browserEgress.service");
const logger = require("firebase-functions/logger");
const {
  admin,
  db,
  auth,
  storage,
} = require("./backendContext");
const {
  DEFAULT_BUCKET,
  DEFAULT_CLOUD_RUN_OPERATION_TIMEOUT_MS,
  DEFAULT_CPU,
  DEFAULT_FUNCTION_REGION,
  DEFAULT_MEMORY,
  DEFAULT_REGION,
  DEFAULT_RUNNER_SHUTDOWN_TIMEOUT_MS,
  INTERNAL_STORAGE_DIR,
  SESSION_RUNNER_SERVICE_ACCOUNT,
} = require("./backendConfig");
const {
  cleanName,
  cloudRunServiceName,
  defaultPreviewStaticRoot,
  httpError,
  isGoogleAlreadyExists,
  isGoogleNotFound,
  normalizeServiceAccountEmail,
  publicGoogleError,
} = require("./backendUtils.helpers");
const {envMapToCloudRunEnv} = require("./env.helpers");
const {normalizeSessionResources} = require("./sessionResources.helpers");
const {
  canonicalRunnerImageReference,
  isSupportedProvisioningSession,
  resolveSessionCapabilities,
} = require("./runnerCatalog.helpers");
const {getSessionImageFreshness} = require("./runnerImageFreshness.service");
const {sessionStatusUpdate} = require("./sessionLifecycle.helpers");
const {isRetryableProvisioningError} = require("./provisioning.helpers");
const {agentRuntimeEnvironment} = require("./agentRuntime.helpers");
const {isAutomationRuntime} = require("./runtimePaths.helpers");
const {automationCloudRunServiceId} = require("./provisioning.helpers");
const {
  isMarkedRuntimeSession,
  runtimeSessionStateUpdate,
} = require("./runtimeReservation.helpers");
const {consumeQaFault} = require("./qaFaultHarness.helpers");
const {buildSharedWorkspaceTemplate} = require("./sharedWorkspaceTemplate.helpers");
const {
  buildUserToolsStorageTemplate,
  prepareUserToolsStorage,
  userToolsStorageForOwner,
} = require("./userToolsStorage.service");

const {
  AUTOMATION_STORAGE_MODE,
  automationOutputRootForWorkspace,
  buildAutomationOutputAccessTemplate,
  buildAutomationStorageTemplate,
  prepareAutomationOutputAccess,
  prepareAutomationStorage,
} = require("./automationStorage.service");

const INTERRUPTED_RUNTIME_WARNING = "runtime_interrupted_checkpoint_recovery_required";
const SHARED_WORKSPACE_STORAGE_MODE = "shared-gcsfuse-v1";
const SHARED_WORKSPACE_READY_MARKER = ".mapache-internal/workspace-ready.json";
const AUTOMATION_CLOUD_RUN_OPERATION_TIMEOUT_MS = 15 * 60 * 1000;

function createCloudRunService(dependencies = {}) {
  return {
    deleteSessionService: (sessionRef, session, options = {}) =>
      deleteSessionService(sessionRef, session, options, dependencies),
    patchSessionService: (sessionRef, session, options = {}) =>
      patchSessionService(sessionRef, session, options, dependencies),
    provisionSessionService: (workspace, sessionRef, session) =>
      provisionSessionService(workspace, sessionRef, session, dependencies),
  };
}

async function provisionSessionService(workspace, sessionRef, session, dependencies = {}) {
  if (!isSupportedProvisioningSession(session)) {
    await sessionRef.update(sessionStatusUpdate(session, "provision_failed", {
      lastError: "unsupported_runner",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, {reconciliationReason: "unsupported_runner"}));
    if (typeof dependencies.releaseChromeWorkspaceSession === "function") {
      await dependencies.releaseChromeWorkspaceSession(sessionRef, session, "provision_failed");
    }
    return;
  }
  let client;
  let claimedSession = session;
  let operationName = session.provisioningCloudRunOperationName || null;
  const parent = `projects/${await getProjectId()}/locations/${session.region}`;
  const serviceName = `${parent}/services/${session.serviceId}`;
  try {
    let claim;
    if (session.provisioningOperationId) {
      claim = await claimProvisioningAttempt(sessionRef, session, dependencies);
      if (["completed", "failed", "in_progress", "stale"].includes(claim.action)) return;
      claimedSession = claim.session;
      operationName = claim.operationName || operationName;
    }

    const operationOptions = provisioningOperationOptions(claimedSession, dependencies);
    client = await (dependencies.auth || auth).getClient();
    if (claim && claim.action === "poll") {
      await waitForOperation(client, {name: operationName}, operationOptions);
    } else {
      const url = `https://run.googleapis.com/v2/${parent}/services?serviceId=${claimedSession.serviceId}`;
      const body = await buildCloudRunService(workspace, claimedSession, dependencies);
      const response = await client.request({url, method: "POST", data: body});
      operationName = response.data && response.data.name || null;
      if (claimedSession.provisioningOperationId) {
        await sessionRef.update({
          provisioningCloudRunOperationName: operationName,
          provisioningState: "running",
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
        });
      }
      await waitForOperation(client, response.data, operationOptions);
    }
    await setPublicInvoker(client, serviceName);
    const service = await getCloudRunService(client, serviceName);
    assertCloudRunServiceIdentity(service, claimedSession);
    const runnerImageMetadata = await deployedRunnerImageMetadata(client, serviceName, claimedSession, service, dependencies);
    await sessionRef.update(sessionStatusUpdate(claimedSession, "running", {
      ...runtimeSessionStateUpdate(claimedSession, "running"),
      serviceUrl: service.uri || null,
      lastError: null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      ...runnerImageMetadata,
      ...provisioningCompletionUpdates(claimedSession, operationName),
    }, {reconciliationReason: "cloud_run_ready"}));
    await markChromeWorkspaceSessionRunning(sessionRef, claimedSession, dependencies);
  } catch (error) {
    let provisioningError = error;
    const provisioningTimedOut = isCloudRunOperationTimeout(error);
    if (client && isGoogleAlreadyExists(error)) {
      try {
        const service = await waitForCloudRunServiceReady(
            client,
            serviceName,
            provisioningOperationOptions(claimedSession, dependencies),
        );
        assertCloudRunServiceIdentity(service, claimedSession);
        await setPublicInvoker(client, serviceName);
        const runnerImageMetadata = await deployedRunnerImageMetadata(client, serviceName, claimedSession, service, dependencies);
        await sessionRef.update(sessionStatusUpdate(claimedSession, "running", {
          ...runtimeSessionStateUpdate(claimedSession, "running"),
          serviceUrl: service.uri,
          lastError: null,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          ...runnerImageMetadata,
          ...provisioningCompletionUpdates(claimedSession, operationName),
        }, {reconciliationReason: "cloud_run_existing_service_reconciled"}));
        await markChromeWorkspaceSessionRunning(sessionRef, claimedSession, dependencies);
        return;
      } catch (reconciliationError) {
        provisioningError = reconciliationError;
      }
    }
    if (client && provisioningTimedOut) {
      const service = await reconcileProvisioningTimeout(client, serviceName, claimedSession);
      if (service) {
        try {
          assertCloudRunServiceIdentity(service, claimedSession);
          await setPublicInvoker(client, serviceName);
          const runnerImageMetadata = await deployedRunnerImageMetadata(client, serviceName, claimedSession, service, dependencies);
          await sessionRef.update(sessionStatusUpdate(claimedSession, "running", {
            ...runtimeSessionStateUpdate(claimedSession, "running"),
            serviceUrl: service.uri,
            lastError: null,
            updatedAt: admin.firestore.FieldValue.serverTimestamp(),
            ...runnerImageMetadata,
            ...provisioningCompletionUpdates(claimedSession, operationName),
          }, {reconciliationReason: "cloud_run_timeout_reconciled"}));
          await markChromeWorkspaceSessionRunning(sessionRef, claimedSession, dependencies);
          return;
        } catch (reconciliationError) {
          provisioningError = reconciliationError;
        }
      }
    }
    if (client && operationName && !provisioningTimedOut) {
      const reconciliation = await reconcileProvisioningError(
          client,
          serviceName,
          claimedSession,
          provisioningError,
      );
      if (reconciliation?.service) {
        const service = reconciliation.service;
        assertCloudRunServiceIdentity(service, claimedSession);
        await setPublicInvoker(client, serviceName);
        const runnerImageMetadata = await deployedRunnerImageMetadata(client, serviceName, claimedSession, service, dependencies);
        await sessionRef.update(sessionStatusUpdate(claimedSession, "running", {
          ...runtimeSessionStateUpdate(claimedSession, "running"),
          serviceUrl: service.uri,
          lastError: null,
          updatedAt: admin.firestore.FieldValue.serverTimestamp(),
          ...runnerImageMetadata,
          ...provisioningCompletionUpdates(claimedSession, operationName),
        }, {reconciliationReason: "cloud_run_interruption_reconciled"}));
        await markChromeWorkspaceSessionRunning(sessionRef, claimedSession, dependencies);
        return;
      }
      if (reconciliation?.pending) {
        throw provisioningPendingError(provisioningError);
      }
    }
    await sessionRef.update(sessionStatusUpdate(claimedSession, "provision_failed", {
      ...runtimeSessionStateUpdate(claimedSession, "failed"),
      lastError: provisioningErrorForSession(claimedSession, provisioningError),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      ...provisioningFailureUpdates(claimedSession, operationName, provisioningError),
    }, {reconciliationReason: "cloud_run_provisioning_failed"}));
    if (typeof dependencies.releaseChromeWorkspaceSession === "function") {
      try {
        await dependencies.releaseChromeWorkspaceSession(sessionRef, claimedSession, "provision_failed");
      } catch (releaseError) {
        logger.warn("Chrome workspace reservation release failed", {
          serviceId: claimedSession.serviceId,
          error: publicGoogleError(releaseError),
        });
      }
    }
    if (typeof dependencies.releaseWorkspaceSyncWriterLease === "function") {
      try {
        await dependencies.releaseWorkspaceSyncWriterLease(sessionRef, claimedSession, "provision_failed");
      } catch (releaseError) {
        logger.warn("Workspace sync-writer lease release failed", {
          serviceId: claimedSession.serviceId,
          error: publicGoogleError(releaseError),
        });
      }
    }
  }
}

async function claimProvisioningAttempt(sessionRef, session, dependencies = {}) {
  const firestore = dependencies.db || db;

  const claim = async (transaction) => {
    const snapshot = transaction ? await transaction.get(sessionRef) : await sessionRef.get();
    if (!snapshot.exists) return {action: "stale", session};

    const latest = {...session, ...snapshot.data()};
    if (latest.provisioningOperationId && latest.provisioningOperationId !== session.provisioningOperationId) {
      return {action: "stale", session: latest};
    }

    const state = provisioningState(latest);
    if (state === "completed") return {action: "completed", session: latest};
    if (state === "failed" && !latest.provisioningRetryable) {
      return {action: "failed", session: latest};
    }
    if (state === "running") {
      if (latest.provisioningCloudRunOperationName) {
        return {
          action: "poll",
          operationName: latest.provisioningCloudRunOperationName,
          session: latest,
        };
      }
      return {action: "in_progress", session: latest};
    }

    const updates = {
      provisioningAttempt: Number(latest.provisioningAttempt || 0) + 1,
      provisioningState: "running",
      provisioningAttemptStartedAt: admin.firestore.FieldValue.serverTimestamp(),
      provisioningAttemptCompletedAt: null,
      provisioningCloudRunOperationName: null,
      provisioningRetryable: false,
      provisioningLastError: null,
    };
    if (transaction) transaction.update(sessionRef, updates);
    else await sessionRef.update(updates);
    return {
      action: "start",
      operationName: null,
      session: {...latest, ...updates},
    };
  };

  if (firestore && typeof firestore.runTransaction === "function") {
    return firestore.runTransaction((transaction) => claim(transaction));
  }
  return claim();
}

function provisioningState(session = {}) {
  if (session.provisioningState === "completed") return "completed";
  if (session.status === "running" && session.serviceUrl) return "completed";
  if (session.provisioningState === "failed" || session.status === "provision_failed") return "failed";
  if (session.provisioningState === "running") return "running";
  return "pending";
}

function provisioningCompletionUpdates(session, operationName) {
  if (!session.provisioningOperationId) return {};
  return {
    provisioningState: "completed",
    provisioningCloudRunOperationName: operationName || session.provisioningCloudRunOperationName || null,
    provisioningAttemptCompletedAt: admin.firestore.FieldValue.serverTimestamp(),
    provisioningRetryable: false,
    provisioningLastError: null,
  };
}

function provisioningFailureUpdates(session, operationName, error) {
  if (!session.provisioningOperationId) return {};
  return {
    provisioningState: "failed",
    provisioningCloudRunOperationName: operationName || session.provisioningCloudRunOperationName || null,
    provisioningAttemptCompletedAt: admin.firestore.FieldValue.serverTimestamp(),
    provisioningRetryable: isRetryableProvisioningError(error),
    provisioningLastError: provisioningErrorForSession(session, error),
  };
}

async function reconcileProvisioningTimeout(client, serviceName, session = {}) {
  try {
    const service = await getCloudRunService(client, serviceName);
    if (isCloudRunServiceReady(service)) {
      assertCloudRunServiceIdentity(service, session);
      return service;
    }
  } catch (error) {
    if (error && error.code === "cloud_run_service_identity_mismatch") throw error;
    if (!isGoogleNotFound(error)) {
      logger.warn("Cloud Run provisioning reconciliation failed", publicGoogleError(error));
    }
  }

  try {
    await client.request({
      url: `https://run.googleapis.com/v2/${serviceName}`,
      method: "DELETE",
    });
  } catch (error) {
    if (!isGoogleNotFound(error)) {
      logger.error("Cloud Run timed-out service cleanup failed", publicGoogleError(error));
    }
  }
  return null;
}

async function reconcileProvisioningError(client, serviceName, session = {}, error) {
  try {
    const service = await getCloudRunService(client, serviceName);
    if (isCloudRunServiceReady(service)) return {service};
    const terminalState = String(service?.terminalCondition?.state || "").trim().toUpperCase();
    if (terminalState === "CONDITION_FAILED") return {pending: false};
    return {pending: true};
  } catch (reconciliationError) {
    if (isGoogleNotFound(reconciliationError)) {
      return {pending: error?.code !== "cloud_run_operation_failed"};
    }
    if (isRetryableProvisioningError(reconciliationError) || isRetryableProvisioningError(error)) {
      logger.warn("Cloud Run provisioning state remains ambiguous; retaining runtime reservation", {
        serviceId: session.serviceId,
        error: publicGoogleError(reconciliationError),
      });
      return {pending: true};
    }
    return {pending: false};
  }
}

function provisioningPendingError(cause) {
  const error = new Error("Cloud Run provisioning is still pending after a control-plane interruption.");
  error.code = "cloud_run_provisioning_pending";
  error.cause = cause;
  return error;
}

function isCloudRunServiceReady(service) {
  return Boolean(
      service &&
      service.uri &&
      service.terminalCondition &&
      service.terminalCondition.state === "CONDITION_SUCCEEDED",
  );
}

async function waitForCloudRunServiceReady(client, serviceName, options = {}) {
  const timeoutMs = positiveOperationNumber(
      options.operationTimeoutMs,
      DEFAULT_CLOUD_RUN_OPERATION_TIMEOUT_MS,
  );
  const pollIntervalMs = positiveOperationNumber(options.operationPollIntervalMs, 2000);
  const maxAttempts = Math.ceil(timeoutMs / pollIntervalMs);
  const sleep = options.sleep || ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)));
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const service = await getCloudRunService(client, serviceName);
    if (isCloudRunServiceReady(service)) return service;
    if (service && service.terminalCondition && service.terminalCondition.state === "CONDITION_FAILED") {
      throw new Error(cleanName(service.terminalCondition.message || "Existing Cloud Run service failed to become ready."));
    }
    if (attempt + 1 < maxAttempts) await sleep(pollIntervalMs);
  }
  const error = new Error(`Existing Cloud Run service did not become ready after ${timeoutMs}ms.`);
  error.code = "cloud_run_existing_service_timeout";
  throw error;
}

async function patchSessionService(sessionRef, session, options = {}, dependencies = {}) {
  if (!session.serviceName) {
    await sessionRef.update(sessionStatusUpdate(session, "needs_service", {
      lastError: "This session has no Cloud Run serviceName yet.",
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, {reconciliationReason: "missing_cloud_run_service"}));
    return;
  }

  try {
    const client = await (dependencies.auth || auth).getClient();
    const url = `https://run.googleapis.com/v2/${session.serviceName}`;
    const body = await buildCloudRunPatch(session, options, dependencies);
    const storageMask = body.template.volumes?.length || body.template.containers?.[0]?.volumeMounts?.length ?
      ",template.volumes,template.executionEnvironment,template.containers.env" : "";
    const automationOutputMask = options.restart && (isMarkedRuntimeSession(session) || isAutomationRuntime(session)) && session.workspaceStoragePrefix ?
      ",template.volumes,template.executionEnvironment" : "";
    const updateMask = (options.restart ?
      "template.containers,template.serviceAccount" :
      isMarkedRuntimeSession(session) ?
        "template.containers.resources,template.serviceAccount" :
        "template.containers.resources.limits,template.serviceAccount") + storageMask +
      (storageMask ? "" : automationOutputMask);
    const response = await client.request({
      url: `${url}?updateMask=${encodeURIComponent(updateMask)}`,
      method: "PATCH",
      data: body,
    });
    await waitForOperation(client, response.data, dependencies);
    const service = await getCloudRunService(client, session.serviceName);
    const runnerImageMetadata = await deployedRunnerImageMetadata(client, session.serviceName, session, service, dependencies);
    await sessionRef.update(sessionStatusUpdate(session, "running", {
      ...runtimeSessionStateUpdate(session, "running"),
      serviceUrl: service.uri || session.serviceUrl || null,
      lastError: null,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      ...runnerImageMetadata,
    }, {reconciliationReason: "cloud_run_ready"}));
    await markChromeWorkspaceSessionRunning(sessionRef, session, dependencies);
  } catch (error) {
    await sessionRef.update(sessionStatusUpdate(session, "update_failed", {
      lastError: publicGoogleError(error),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, {reconciliationReason: "cloud_run_update_failed"}));
  }
}

async function markChromeWorkspaceSessionRunning(sessionRef, session, dependencies = {}) {
  if (typeof dependencies.markChromeWorkspaceSessionRunning !== "function") return;
  await dependencies.markChromeWorkspaceSessionRunning(sessionRef, session);
}

async function deleteSessionService(sessionRef, session, options = {}, dependencies = {}) {
  const serviceName = deletionServiceName(session);
  if (!serviceName) {
    await markSessionStoppedIfNeeded(dependencies, sessionRef, session, options);
    return deletionResult(options, {serviceAbsent: true, shutdownAcknowledged: true, skipped: true});
  }

  let shutdownResult = {ok: true, skipped: true};
  try {
    if (options.reason === "scheduled_hours_end") {
      // Scheduled close is a hard boundary: do not wait for agent turns,
      // shell jobs, or the runner's cooperative checkpoint path.
      shutdownResult = {ok: false, skipped: true};
    } else {
      shutdownResult = await requestRunnerShutdown(session, {
        requireAcknowledgement: options.requireAcknowledgement === true,
        timeoutMs: dependencies.shutdownTimeoutMs,
      });
    }
    if (await consumeQaFault(sessionRef, session, "uncertain-replacement", {
      db: dependencies.db || db,
      workspace: {agentUiVersion: session.agentUiVersion},
    })) {
      const error = new Error("qa_injected_uncertain_replacement");
      error.code = "qa_injected_uncertain_replacement";
      throw error;
    }
    const client = await (dependencies.auth || auth).getClient();
    const url = `https://run.googleapis.com/v2/${serviceName}`;
    const response = await client.request({url, method: "DELETE"});
    await waitForOperation(client, response.data, dependencies);
    const deletionConfirmed = await waitForCloudRunServiceDeleted(client, serviceName, dependencies);
    await markSessionStoppedIfNeeded(dependencies, sessionRef, session, options);
    if (deletionConfirmed === "absent" && (options.recoveryWarning || !shutdownResult.ok)) {
      await recordInterruptedRuntimeWarning(sessionRef);
    }
    return deletionResult(options, {
      serviceAbsent: true,
      shutdownAcknowledged: shutdownResult.ok !== false,
      persistenceWarning: options.recoveryWarning || shutdownResult.ok === false,
    });
  } catch (error) {
    if (options.requireAcknowledgement && error.code === "runner_shutdown_failed") {
      shutdownResult = {ok: false};
      // Recovery can proceed when Cloud Run independently confirms there is
      // no old container to save. An unreachable existing service is retained.
      try {
        const client = await (dependencies.auth || auth).getClient();
        await getCloudRunService(client, serviceName);
      } catch (lookupError) {
        if (isGoogleNotFound(lookupError)) error = lookupError;
      }
    }
    if (isGoogleNotFound(error)) {
      await markSessionStoppedIfNeeded(dependencies, sessionRef, session, options);
      if (options.recoveryWarning || shutdownResult.ok === false) {
        await recordInterruptedRuntimeWarning(sessionRef);
      }
      return deletionResult(options, {
        serviceAbsent: true,
        shutdownAcknowledged: shutdownResult.ok !== false,
        persistenceWarning: options.recoveryWarning || shutdownResult.ok === false,
      });
    }

    const failureState = options.reason === "manual" || options.reason === "idle_timeout" ? "stop_failed" : "delete_failed";
    await sessionRef.update(sessionStatusUpdate(session, failureState, {
      lastError: publicGoogleError(error),
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
    }, {reconciliationReason: failureState === "stop_failed" ? "cloud_run_stop_failed" : "cloud_run_delete_failed"}));
    return deletionResult(options, {
      serviceAbsent: false,
      shutdownAcknowledged: shutdownResult.ok !== false,
      errorCode: cleanName(error.code || "cloud_run_delete_failed"),
    });
  }
}

function deletionServiceName(session = {}) {
  if (isAutomationRuntime(session)) {
    const runId = String(session.automationRunId || session.runId || "").trim();
    if (runId) return cloudRunServiceName(session.region || DEFAULT_REGION, automationCloudRunServiceId(runId));
  }
  return String(session.serviceName || "").trim();
}

function deletionResult(options, result) {
  return options.returnDetails === true ? result : result.serviceAbsent === true;
}

async function markSessionStoppedIfNeeded(dependencies, sessionRef, session, options = {}) {
  if (options.skipSessionState === true) return;
  await markSessionStopped(dependencies, sessionRef, session, options.reason);
}

async function markSessionStopped(dependencies, sessionRef, session, reason) {
  if (typeof dependencies.markSessionStopped !== "function") {
    throw new Error("Cloud Run deletion requires a markSessionStopped dependency.");
  }
  await dependencies.markSessionStopped(sessionRef, session, reason);
}

async function buildCloudRunService(workspace, session, dependencies = {}) {
  const storageClient = dependencies.storage || storage;
  const automationStorage = isAutomationRuntime(session) ?
    await prepareAutomationStorage(session.automationStorage, storageClient) : null;
  const userToolsStorage = userToolsStorageForRuntime(workspace, session, dependencies);
  if (userToolsStorage) await prepareUserToolsStorage(userToolsStorage, storageClient);
  const sharedTemplate = automationStorage ? buildAutomationStorageTemplate(automationStorage) :
    sharedWorkspaceTemplateFor(workspace && workspace.sharedStorage);
  const automationOutputAccess = automationStorage ? null : await prepareMainAutomationOutputAccess(
      workspace,
      session,
      storageClient,
  );
  const storageTemplate = mergeStorageTemplates(
      sharedTemplate,
      automationOutputAccess ? buildAutomationOutputAccessTemplate(automationOutputAccess) : {},
      (isMarkedRuntimeSession(session) || isAutomationRuntime(session)) && workspace?.storagePrefix ?
        await buildUploadsStorageTemplate(workspace, storageClient) : {},
      userToolsStorage ? buildUserToolsStorageTemplate(userToolsStorage) : {},
  );
  const trustedWorkspaceFields = automationStorage ? {
    runtimeStorageMode: "private",
    workspaceStorageMode: AUTOMATION_STORAGE_MODE,
    automationOutputDir: automationStorage.output.path,
  } : trustedWorkspaceRuntimeFields(workspace && workspace.sharedStorage);
  const container = {
    image: canonicalRunnerImageReference(session) || session.image,
    ports: [{containerPort: 8080}],
    resources: runtimeResourceRequirements(session),
    env: [
      ...await sessionRunnerEnv({
        ...session,
        workspaceId: workspace.id,
        workspaceStorageBucket: workspace.bucket || DEFAULT_BUCKET,
        workspaceStoragePrefix: workspace.storagePrefix,
        ...trustedWorkspaceFields,
      }, {}, dependencies),
    ],
    ...(storageTemplate.containers?.[0] || {}),
  };
  return {
    ...(Object.keys(cloudRunServiceLabels(session)).length ? {
      labels: cloudRunServiceLabels(session),
    } : {}),
    template: {
      ...storageTemplate,
      serviceAccount: requireRunnerServiceAccount(session),
      scaling: {
        minInstanceCount: 1,
        maxInstanceCount: 1,
      },
      containers: [container],
    },
  };
}

async function buildCloudRunPatch(session, options = {}, dependencies = {}) {
  const storageClient = dependencies.storage || storage;
  const automationStorage = isAutomationRuntime(session) ?
    await prepareAutomationStorage(session.automationStorage, storageClient) : null;
  const userToolsStorage = userToolsStorageForRuntime(null, session, dependencies);
  if (userToolsStorage) await prepareUserToolsStorage(userToolsStorage, storageClient);
  const sharedTemplate = automationStorage ? buildAutomationStorageTemplate(automationStorage) :
    sharedWorkspaceTemplateFor(options.trustedStorageDescriptor);
  const automationOutputAccess = automationStorage ? null : await prepareMainAutomationOutputAccess({
    bucket: session.workspaceStorageBucket,
    storagePrefix: session.workspaceStoragePrefix,
  }, session, storageClient);
  const storageTemplate = mergeStorageTemplates(
      sharedTemplate,
      automationOutputAccess ? buildAutomationOutputAccessTemplate(automationOutputAccess) : {},
      (isMarkedRuntimeSession(session) || isAutomationRuntime(session)) && session.workspaceStoragePrefix ?
        await buildUploadsStorageTemplate(session, storageClient) : {},
      userToolsStorage ? buildUserToolsStorageTemplate(userToolsStorage) : {},
  );
  const trustedWorkspaceFields = automationStorage ? {
    runtimeStorageMode: "private", workspaceStorageMode: AUTOMATION_STORAGE_MODE,
    automationOutputDir: automationStorage.output.path,
  } : trustedWorkspaceRuntimeFields(options.trustedStorageDescriptor);
  const patchSession = {...session, ...trustedWorkspaceFields};
  const container = {
    image: canonicalRunnerImageReference(session) || session.image,
    resources: runtimeResourceRequirements(session),
    env: options.restart || Object.keys(trustedWorkspaceFields).length > 0 ? await sessionRunnerEnv(patchSession,
      options.restart ? {restartNonce: Date.now().toString()} : {}, dependencies) : undefined,
    ...(storageTemplate.containers?.[0] || {}),
  };
  return {
    template: {
      ...storageTemplate,
      serviceAccount: requireRunnerServiceAccount(session),
      scaling: {
        minInstanceCount: 1,
        maxInstanceCount: 1,
      },
      containers: [container],
    },
  };
}

async function prepareMainAutomationOutputAccess(workspace, session, storageClient) {
  if (!isMarkedRuntimeSession(session) || !workspace?.storagePrefix) return null;
  const descriptor = automationOutputRootForWorkspace(workspace);
  return prepareAutomationOutputAccess(descriptor, storageClient);
}

function mergeStorageTemplates(...templates) {
  const fragments = templates.filter((template) => template && Object.keys(template).length);
  if (!fragments.length) return {};
  const volumes = fragments.flatMap((template) => template.volumes || []);
  const volumeMounts = fragments.flatMap((template) => template.containers?.[0]?.volumeMounts || []);
  return {
    executionEnvironment: fragments.find((template) => template.executionEnvironment)?.executionEnvironment,
    ...(volumes.length ? {volumes} : {}),
    ...(volumeMounts.length ? {containers: [{volumeMounts}]} : {}),
  };
}

function userToolsStorageForRuntime(workspace, session, dependencies = {}) {
  const ownerUid = String(workspace?.ownerUid || session?.ownerUid || "").trim();
  if (!ownerUid) return null;
  const bucketName = dependencies.userToolsStorageBucket || process.env.USER_TOOLS_STORAGE_BUCKET || DEFAULT_BUCKET;
  if (!bucketName) return null;
  return userToolsStorageForOwner(ownerUid, {
    bucketName,
  });
}

function sharedWorkspaceTemplateFor(descriptor) {
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) return {};
  // A legacy workspace has no migration descriptor and keeps its old template.
  // An incomplete or non-ready descriptor is not mountable; client/session
  // bucket fields are never consulted here.
  if (descriptor.state && String(descriptor.state).trim().toLowerCase() !== "ready") return {};
  if (!descriptor.bucketName || !descriptor.storageGeneration) return {};
  return buildSharedWorkspaceTemplate({
    bucketName: descriptor.bucketName,
    storageGeneration: descriptor.storageGeneration,
  });
}

function cloudRunServiceLabels(session = {}) {
  if (!isAutomationRuntime(session)) return {};
  return {
    "mapache-runtime-kind": "automation",
    "mapache-automation-run": automationLabelValue(session.automationRunId || session.runId),
    "mapache-workspace": automationLabelValue(session.workspaceId),
    "mapache-owner": automationLabelValue(session.ownerUid),
  };
}

function automationLabelValue(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex").slice(0, 40);
}

function assertCloudRunServiceIdentity(service = {}, session = {}) {
  if (!isAutomationRuntime(session)) return true;
  const labels = service.labels || service.metadata?.labels || {};
  const expected = cloudRunServiceLabels(session);
  if (!Object.entries(expected).every(([key, value]) => labels[key] === value)) {
    const error = new Error("cloud_run_service_identity_mismatch");
    error.code = "cloud_run_service_identity_mismatch";
    throw error;
  }
  return true;
}

function provisioningOperationOptions(session, dependencies = {}) {
  if (!isAutomationRuntime(session)) return dependencies;
  return {
    ...dependencies,
    operationTimeoutMs: positiveOperationNumber(
        dependencies.automationOperationTimeoutMs,
        positiveOperationNumber(dependencies.operationTimeoutMs, AUTOMATION_CLOUD_RUN_OPERATION_TIMEOUT_MS),
    ),
  };
}

function provisioningErrorForSession(session, error) {
  if (!isAutomationRuntime(session)) return publicGoogleError(error);
  if (error && error.code === "cloud_run_service_identity_mismatch") return error.code;
  if (error && error.code === "cloud_run_operation_timeout") return error.code;
  const message = String(error && error.message || "").toLowerCase();
  if (/quota|resource exhausted/.test(message)) return "cloud_run_quota_exceeded";
  if (/permission|unauthenticated|forbidden/.test(message)) return "cloud_run_permission_denied";
  if (error && /^[a-z][a-z0-9_]{2,127}$/.test(String(error.code || ""))) return error.code;
  return "automation_provisioning_failed";
}

function trustedWorkspaceRuntimeFields(descriptor) {
  if (!descriptor || typeof descriptor !== "object" || Array.isArray(descriptor)) return {};
  if (String(descriptor.state || "ready").trim().toLowerCase() !== "ready" || !descriptor.bucketName || !descriptor.storageGeneration) {
    return {};
  }
  return {
    runtimeStorageMode: "private",
    workspaceStorageBucket: String(descriptor.bucketName),
    workspaceStorageGeneration: String(descriptor.storageGeneration),
    workspaceStorageMode: SHARED_WORKSPACE_STORAGE_MODE,
    workspaceStorageReadyMarker: cleanName(descriptor.readyMarker || SHARED_WORKSPACE_READY_MARKER) || SHARED_WORKSPACE_READY_MARKER,
  };
}

function runnerServiceAccountValue(options = {}) {
  const envValue = Object.prototype.hasOwnProperty.call(options, "envValue") ?
    options.envValue :
    process.env.SESSION_RUNNER_SERVICE_ACCOUNT;
  const paramValue = Object.prototype.hasOwnProperty.call(options, "paramValue") ?
    options.paramValue :
    SESSION_RUNNER_SERVICE_ACCOUNT.value();
  return normalizeServiceAccountEmail(envValue || paramValue || "");
}

function requireRunnerServiceAccount(session = {}, options = {}) {
  const serviceAccount = runnerServiceAccountValue(options) ||
    normalizeServiceAccountEmail(session.serviceAccount || "");
  if (!serviceAccount) {
    throw new Error("Set SESSION_RUNNER_SERVICE_ACCOUNT to a least-privilege Cloud Run runtime service account before provisioning sessions.");
  }
  return serviceAccount;
}

async function sessionRunnerEnv(session, options = {}, dependencies = {}) {
  const capabilities = resolveSessionCapabilities(session);
  const runtime = runtimeStorageForSession(session);
  const terminal = terminalCommandEnv(session, runtime);
  const terminalKind = "pi";
  const homeDir = runtime.homeDir;
  const piAgentDir = runtime.piAgentDir;
  const environmentEntryIds = sessionEnvironmentEntryIds(session);
  const genericEnvironment = typeof dependencies.buildGenericEnvironmentEnv === "function" ?
    await dependencies.buildGenericEnvironmentEnv(session, environmentEntryIds) : {};
  const googleMcpRuntime = typeof dependencies.resolveGoogleMcpRuntime === "function" ?
    await dependencies.resolveGoogleMcpRuntime(session) : {mcpConfig: session.mcpConfig, env: {}};
  const env = [
    ...envMapToCloudRunEnv({
      ...(session.workspaceEnv || {}),
      ...(session.sessionEnv || {}),
      ...genericEnvironment,
    }),
    ...trustedRuntimeEnv(googleMcpRuntime.env),
    {name: "FIREBASE_PROJECT_ID", value: process.env.GCLOUD_PROJECT || ""},
    {name: "MAPACHE_RUNTIME_KIND", value: session.runtimeKind || "main"},
    {name: "MAPACHE_AUTOMATION_RUN_ID", value: session.automationRunId || ""},
    {name: "MAPACHE_RUNTIME_STORAGE_MODE", value: runtime.storageMode},
    {name: "MAPACHE_RUNTIME_ID", value: runtime.identity},
    {name: "MAPACHE_RUNTIME_ROOT", value: runtime.root},
    {name: "HOME", value: homeDir},
    {name: "MAPACHE_HOME_DIR", value: homeDir},
    {name: "MAPACHE_WORKSPACE_BIN_DIR", value: "/workspace/.local/bin"},
    {name: "MAPACHE_USER_BIN_DIR", value: "/root/.local/bin"},
    {name: "OWNER_UID", value: session.ownerUid || ""},
    {name: "WORKSPACE_ID", value: session.workspaceId || ""},
    {name: "SESSION_ID", value: session.runnerSessionId || ""},
    {name: "STORAGE_BUCKET", value: session.workspaceStorageBucket || DEFAULT_BUCKET || ""},
    {name: "STORAGE_PREFIX", value: session.workspaceStoragePrefix || ""},
    {name: "WORKSPACE_STORAGE_MODE", value: session.workspaceStorageMode || ""},
    {name: "MAPACHE_AUTOMATION_OUTPUT_DIR", value: session.automationOutputDir || session.automationStorage?.output?.path || ""},
    {name: "MAPACHE_CHROME_PROFILE_SEED", value: stringifyChromeProfileSeed(session.chromeProfileSeed)},
    {name: "MAPACHE_CHROME_PROFILE_INITIALIZATION", value: stringifyChromeProfileInitialization(session.chromeProfileInitialization)},
    {name: "WORKSPACE_STORAGE_GENERATION", value: session.workspaceStorageGeneration || ""},
    {name: "WORKSPACE_STORAGE_READY_MARKER", value: session.workspaceStorageReadyMarker || ""},
    {name: "HOME_STORAGE_BUCKET", value: runtime.isPrivate ? "" : session.homeStorageBucket || session.workspaceStorageBucket || DEFAULT_BUCKET || ""},
    {name: "HOME_STORAGE_PREFIX", value: runtime.isPrivate ? "" : session.homeStoragePrefix || homeStoragePrefix(session.workspaceStoragePrefix)},
    {name: "HOME_SYNC_MODE", value: runtime.isPrivate ? "ephemeral" : cleanName(session.homeMode || "persistent") || "persistent"},
    {name: "HOME_ARCHIVE_NAME", value: cleanName(session.homeArchiveName || "home.tar.gz") || "home.tar.gz"},
    {name: "PI_SESSION_DIR", value: runtime.piSessionDir},
    {name: "PI_SESSION_STORAGE_BUCKET", value: runtime.isPrivate ? "" : session.piSessionStorageBucket || session.workspaceStorageBucket || DEFAULT_BUCKET || ""},
    {
      name: "PI_SESSION_STORAGE_PREFIX",
      value: runtime.isPrivate ? "" : session.piSessionStoragePrefix || piSessionStoragePrefix(session.workspaceStoragePrefix, runtime.identity),
    },
    {name: "PI_SESSION_JSONL_PATH", value: runtime.isPrivate ? "" : session.piSessionJsonlPath || ""},
    {name: "PI_CODING_AGENT_DIR", value: piAgentDir},
    {name: "MAPACHE_PRIVATE_GIT_DIR", value: runtime.privateGitDir},
    {name: "SESSION_NAME", value: cleanName(session.name || "Terminal session")},
    {name: "HARNESS_ID", value: "pi"},
    {name: "TERMINAL_COMMAND", value: terminal.command},
    {name: "TERMINAL_ARGS", value: JSON.stringify(terminal.args)},
    {name: "TERMINAL_KIND", value: terminalKind},
    {name: "SESSION_SHUTDOWN_TOKEN", value: session.shutdownToken || ""},
    {name: "SESSION_BROWSER_TOKEN_SECRET", value: session.browserAccessTokenSecret || ""},
    {name: "MAPACHE_AUTOMATION_AGENT_TOKEN_URL", value: automationAgentFunctionUrl("automationAgentToken")},
    {name: "MAPACHE_AUTOMATION_AGENT_API_URL", value: automationAgentFunctionUrl("api")},
    ...agentRuntimeEnvironment(session),
    {name: "WORKSPACE_SOURCE_TYPE", value: cleanName(session.sourceType || "blank") || "blank"},
    {name: "WORKSPACE_SYNC_ROLE", value: cleanName(session.syncWriterRole || "writer") || "writer"},
    {name: "WORKSPACE_SYNC_POLICY_MODE", value: cleanName(session.syncPolicyMode || "blank") || "blank"},
    {name: "WORKSPACE_SYNC_POLICY_EXCLUDE", value: stringifySyncPolicyExclude(session.syncPolicyExclude)},
    {name: "MCP_CONFIG", value: stringifyMcpConfig(googleMcpRuntime.mcpConfig || session.mcpConfig)},
    {name: "RUNNER_CAPABILITIES", value: JSON.stringify(capabilities)},
    options.restartNonce ? {name: "RESTART_NONCE", value: options.restartNonce} : null,
  ];

  if (capabilities.preview) {
    env.push(
        {name: "PREVIEW_ENABLED", value: "true"},
        {name: "PREVIEW_BASE_PATH", value: "/preview"},
        {name: "PREVIEW_STATIC_ROOT", value: defaultPreviewStaticRoot(capabilities)},
        {name: "PREVIEW_INJECT_LOGGER", value: "true"},
        {name: "PREVIEW_LOG_LIMIT", value: "500"},
        {name: "MAPACHE_RUNNER_URL", value: "http://127.0.0.1:8080"},
        {name: "MAPACHE_PREVIEW_URL", value: "http://127.0.0.1:8080/preview/"},
        {name: "MAPACHE_QA_DIR", value: runtime.browserQaDir},
    );
  }

  if (cleanName(session.sourceType) === "github") {
    env.push(
        {name: "GITHUB_REPO_URL", value: cleanName(session.sourceRepoUrl || "")},
        {name: "GITHUB_REPO_OWNER", value: cleanName(session.sourceRepoOwner || "")},
        {name: "GITHUB_REPO_NAME", value: cleanName(session.sourceRepoName || "")},
        {name: "GITHUB_REQUESTED_BRANCH", value: cleanName(session.sourceRequestedBranch || "")},
        {name: "GITHUB_REQUESTED_COMMIT", value: cleanName(session.sourceRequestedCommit || "")},
        {name: "GITHUB_RESOLVED_BRANCH", value: cleanName(session.sourceResolvedBranch || "")},
        {name: "GITHUB_RESOLVED_COMMIT", value: cleanName(session.sourceResolvedCommit || "")},
        {
          name: "GITHUB_CHECKOUT_REF",
          value: cleanName(
              session.sourceResolvedCommit ||
              session.sourceRequestedCommit ||
              session.sourceResolvedBranch ||
              session.sourceRequestedBranch ||
              "",
          ),
        },
    );

    if (typeof dependencies.buildGithubAuthEnv === "function") {
      env.push(...await dependencies.buildGithubAuthEnv(session));
    }
  }

  if (capabilities.chrome) {
    env.push(...await (dependencies.browserEgressEnvironment || browserEgressEnvironment)(session));
    env.push(
        {name: "CHROME_PROFILE_DIR", value: runtime.chromeProfileDir},
        {name: "CHROME_CDP_HOST", value: "127.0.0.1"},
        {name: "CHROME_CDP_PORT", value: "9222"},
        {name: "CHROME_DISPLAY", value: ":99"},
        {name: "CHROME_NOVNC_PORT", value: "6080"},
        {name: "CHROME_VNC_HOST", value: "127.0.0.1"},
        {name: "CHROME_VNC_PORT", value: "5900"},
        {name: "MAPACHE_BROWSER_CDP_URL", value: "http://127.0.0.1:9222"},
        {name: "MAPACHE_BROWSER_STATUS_URL", value: "http://127.0.0.1:8080/browser/status"},
        {name: "MAPACHE_BROWSER_ACTIVITY_URL", value: "http://127.0.0.1:8080/browser/activity"},
    );
  }

  return env.filter(Boolean);
}

function automationAgentFunctionUrl(name) {
  const projectId = String(process.env.GCLOUD_PROJECT || process.env.GOOGLE_CLOUD_PROJECT || "").trim();
  if (!/^[a-z][a-z0-9-]{4,61}[a-z0-9]$/.test(projectId)) return "";
  return `https://${DEFAULT_FUNCTION_REGION}-${projectId}.cloudfunctions.net/${name}`;
}

function trustedRuntimeEnv(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return [];
  return Object.entries(value).map(([name, item]) => ({
    name,
    value: item == null ? "" : String(item),
  }));
}

function sessionEnvironmentEntryIds(session = {}) {
  const selected = Array.isArray(session.environmentEntryIds) ?
    session.environmentEntryIds :
    (Array.isArray(session.genericEnvironmentEntryIds) ? session.genericEnvironmentEntryIds : []);
  return [...new Set(selected.map((id) => String(id || "").trim()).filter(Boolean))];
}

function terminalCommandEnv(session, runtime = runtimeStorageForSession(session)) {
  return {
    command: "pi",
    args: ["--session-dir", runtime.piSessionDir, "-c"],
  };
}

function runtimeStorageForSession(session = {}) {
  const storageMode = isAutomationRuntime(session) ||
    cleanName(session.runtimeStorageMode).toLowerCase() === "private" ||
    cleanName(session.workspaceStorageMode).toLowerCase() === SHARED_WORKSPACE_STORAGE_MODE ?
    "private" : "shared";
  const identity = normalizeRuntimeIdentity(session.runId || session.runnerSessionId || session.id || "session");
  const root = storageMode === "private" ? `/var/lib/mapache/runtimes/${identity}` : "";
  const homeDir = storageMode === "private" ? `${root}/home` : cleanHomeDir(session.homeDir || "/root");
  return {
    storageMode,
    isPrivate: storageMode === "private",
    identity,
    root,
    homeDir,
    piAgentDir: storageMode === "private" ? `${root}/agent-state/pi` : `${homeDir}/.pi/agent`.replace(/\/+/g, "/"),
    piSessionDir: storageMode === "private" ? `${root}/agent-state/sessions` :
      session.piSessionDir || piSessionDir(identity, homeDir),
    browserQaDir: storageMode === "private" ? `${root}/qa` : "/workspace/.mapache/qa",
    chromeProfileDir: storageMode === "private" ? `${root}/chrome/profile` : "/var/lib/mapache/chrome/profile",
    privateGitDir: storageMode === "private" ?
      (cleanName(session.workspaceStorageMode).toLowerCase() === SHARED_WORKSPACE_STORAGE_MODE && !isAutomationRuntime(session) ?
        "/var/lib/mapache/git/repository" : `${root}/git/repository`) : "",
  };
}

function normalizeRuntimeIdentity(value) {
  const normalized = String(value || "").trim();
  const safe = normalized.replace(/[^A-Za-z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^[-_]+|[-_]+$/g, "");
  return (safe || "session").slice(0, 160);
}

function homeStoragePrefix(workspaceStoragePrefix) {
  const cleanPrefix = String(workspaceStoragePrefix || "").replace(/^\/+|\/+$/g, "");
  return cleanPrefix ? `${cleanPrefix}/${INTERNAL_STORAGE_DIR}/home` : "";
}

function piSessionDir(sessionId, homeDir = "/root") {
  const cleanSessionId = cleanName(sessionId);
  const cleanDir = cleanHomeDir(homeDir);
  return cleanSessionId ?
    `${cleanDir}/.pi/agent/mapache-sessions/${cleanSessionId}` :
    `${cleanDir}/.pi/agent/mapache-sessions/session`;
}

function cleanHomeDir(value) {
  const path = cleanName(value || "/root").replace(/\/+$/, "");
  return path && path.startsWith("/") ? path : "/root";
}

function piSessionStoragePrefix(workspaceStoragePrefix, sessionId) {
  const cleanPrefix = String(workspaceStoragePrefix || "").replace(/^\/+|\/+$/g, "");
  const cleanSessionId = cleanName(sessionId);
  if (!cleanPrefix || !cleanSessionId) return "";
  return `${cleanPrefix}/${INTERNAL_STORAGE_DIR}/sessions/${cleanSessionId}/pi-session`;
}

function stringifySyncPolicyExclude(value) {
  try {
    return JSON.stringify(Array.isArray(value) ? value : []);
  } catch (error) {
    return "[]";
  }
}

function stringifyChromeProfileSeed(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  try {
    return JSON.stringify(value);
  } catch (error) {
    return "";
  }
}

function stringifyChromeProfileInitialization(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "";
  try {
    return JSON.stringify({
      mode: String(value.mode || "").slice(0, 32),
      reason: String(value.reason || "").slice(0, 64),
      capturedAt: value.capturedAt || null,
      ageMs: Number.isFinite(value.ageMs) ? value.ageMs : null,
    });
  } catch (error) {
    return "";
  }
}

function stringifyMcpConfig(value) {
  try {
    const config = value && typeof value === "object" ? value : {};
    const servers = config.mcpServers && typeof config.mcpServers === "object" && !Array.isArray(config.mcpServers) ?
      config.mcpServers :
      {};
    return JSON.stringify({version: 1, mcpServers: servers});
  } catch (error) {
    return JSON.stringify({version: 1, mcpServers: {}});
  }
}

async function requestRunnerShutdown(session, options = {}) {
  if (!session.serviceUrl || !session.shutdownToken) {
    if (options.requireAcknowledgement) {
      throw Object.assign(new Error("runner_shutdown_unavailable"), {code: "runner_shutdown_failed"});
    }
    return {ok: true, skipped: true};
  }

  const controller = new AbortController();
  const timeoutMs = positiveOperationNumber(options.timeoutMs, DEFAULT_RUNNER_SHUTDOWN_TIMEOUT_MS);
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${session.serviceUrl.replace(/\/+$/, "")}/shutdown`, {
      method: "POST",
      headers: {"x-shutdown-token": session.shutdownToken},
      signal: controller.signal,
    });
    if (!response.ok) {
      const error = new Error(`runner_shutdown_http_${response.status || "failed"}`);
      error.code = "runner_shutdown_failed";
      throw error;
    }
    return {ok: true};
  } catch (error) {
    logger.warn("runner shutdown request failed", {
      serviceId: session.serviceId,
      error: cleanName(error.message || error),
    });
    if (options.requireAcknowledgement) {
      const failure = new Error("runner_shutdown_failed");
      failure.code = "runner_shutdown_failed";
      throw failure;
    }
    return {ok: false};
  } finally {
    clearTimeout(timeout);
  }
}

async function waitForCloudRunServiceDeleted(client, serviceName, options = {}) {
  const timeoutMs = positiveOperationNumber(
      options.operationTimeoutMs,
      DEFAULT_CLOUD_RUN_OPERATION_TIMEOUT_MS,
  );
  const pollIntervalMs = positiveOperationNumber(options.operationPollIntervalMs, 2000);
  const maxAttempts = Math.ceil(timeoutMs / pollIntervalMs);
  const sleep = options.sleep || ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)));
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await getCloudRunService(client, serviceName);
    } catch (error) {
      if (isGoogleNotFound(error)) return "absent";
      throw error;
    }
    if (attempt + 1 < maxAttempts) await sleep(pollIntervalMs);
  }
  const error = new Error(`Cloud Run service deletion was not confirmed after ${timeoutMs}ms.`);
  error.code = "cloud_run_delete_confirmation_timeout";
  throw error;
}

async function recordInterruptedRuntimeWarning(sessionRef) {
  await sessionRef.update({
    agentRuntimeRecoveryWarning: "interrupted",
    agentRuntimeRecoveryWarningAt: admin.firestore.FieldValue.serverTimestamp(),
    lastError: INTERRUPTED_RUNTIME_WARNING,
    updatedAt: admin.firestore.FieldValue.serverTimestamp(),
  });
}

async function setPublicInvoker(client, serviceName) {
  const url = `https://run.googleapis.com/v2/${serviceName}:setIamPolicy`;
  await client.request({
    url,
    method: "POST",
    data: {
      policy: {
        bindings: [{
          role: "roles/run.invoker",
          members: ["allUsers"],
        }],
      },
    },
  });
}

async function waitForOperation(client, operation, options = {}) {
  if (!operation || !operation.name) return;
  const timeoutMs = positiveOperationNumber(
      options.operationTimeoutMs,
      DEFAULT_CLOUD_RUN_OPERATION_TIMEOUT_MS,
  );
  const pollIntervalMs = positiveOperationNumber(options.operationPollIntervalMs, 2000);
  const maxAttempts = Math.ceil(timeoutMs / pollIntervalMs);
  const sleep = options.sleep || ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)));
  const url = `https://run.googleapis.com/v2/${operation.name}`;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const response = await client.request({url, method: "GET"});
    if (response.data && response.data.done) {
      if (response.data.error) {
        const error = new Error(JSON.stringify(response.data.error));
        error.code = "cloud_run_operation_failed";
        error.operationError = response.data.error;
        throw error;
      }
      return response.data;
    }
    if (attempt + 1 < maxAttempts) await sleep(pollIntervalMs);
  }
  const error = new Error(`Cloud Run operation timed out after ${timeoutMs}ms.`);
  error.code = "cloud_run_operation_timeout";
  throw error;
}

function positiveOperationNumber(value, fallback) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function isCloudRunOperationTimeout(error) {
  return Boolean(error && error.code === "cloud_run_operation_timeout");
}

async function getCloudRunService(client, serviceName) {
  const url = `https://run.googleapis.com/v2/${serviceName}`;
  const response = await client.request({url, method: "GET"});
  return response.data || {};
}

async function deployedRunnerImageMetadata(client, serviceName, session, service, dependencies = {}) {
  try {
    const revisionName = service.latestReadyRevision ||
      service.latestReadyRevisionName ||
      service.latestCreatedRevision ||
      service.latestCreatedRevisionName;
    if (!revisionName) return {};
    const fullRevisionName = revisionName.startsWith("projects/") ?
      revisionName : `${serviceName.slice(0, serviceName.lastIndexOf("/services/"))}/revisions/${revisionName}`;
    const response = await client.request({
      url: `https://run.googleapis.com/v2/${fullRevisionName}`,
      method: "GET",
    });
    const revision = response.data || {};
    const digest = revision.imageDigest ||
      revision.containers?.[0]?.imageDigest ||
      revision.template?.containers?.[0]?.imageDigest ||
      "";
    if (!digest) return {};
    let currentDigest = null;
    if (typeof dependencies.getCurrentRunnerImageDigest === "function") {
      currentDigest = await dependencies.getCurrentRunnerImageDigest(session);
    }
    const selectedImage = canonicalRunnerImageReference({...session, runnerImageDigest: ""}) || session.image || "";
    const packageName = selectedImage.replace(/@sha256:[0-9a-f]{64}$/i, "").replace(/:[^/:]+$/, "");
    const runnerImageReference = /^sha256:[0-9a-f]{64}$/i.test(String(digest)) ?
      `${packageName}@${String(digest).toLowerCase()}` :
      `${packageName}${String(digest).startsWith("@") ? digest : `@${digest}`}`;
    return {
      runnerImageDigest: digest,
      runnerImageReference,
      runnerImageCurrentDigest: currentDigest || null,
      runnerImageFreshness: getSessionImageFreshness({
        ...session,
        status: "running",
        runnerImageDigest: digest,
      }, currentDigest),
    };
  } catch (error) {
    logger.warn("runner image deployment metadata lookup failed", {
      serviceId: session.serviceId,
      error: error.message || String(error),
    });
    return {};
  }
}

async function getProjectId() {
  return process.env.GCLOUD_PROJECT || process.env.GCP_PROJECT || await auth.getProjectId();
}

function normalizeResources(payload) {
  return normalizeSessionResources(payload, {
    defaultResources: {cpu: DEFAULT_CPU, memory: DEFAULT_MEMORY},
  });
}

function resourceLimits(resources) {
  return {
    cpu: resources.cpu,
    memory: resources.memory,
  };
}

function runtimeResourceRequirements(session = {}) {
  const resources = {limits: resourceLimits(session.resources)};
  if (isMarkedRuntimeSession(session)) resources.cpuIdle = false;
  return resources;
}

module.exports = {
  assertCloudRunServiceIdentity,
  buildCloudRunPatch,
  buildCloudRunService,
  cloudRunServiceLabels,
  createCloudRunService,
  homeStoragePrefix,
  normalizeResources,
  piSessionDir,
  piSessionStoragePrefix,
  requestRunnerShutdown,
  requireRunnerServiceAccount,
  resourceLimits,
  runtimeStorageForSession,
  runtimeResourceRequirements,
  runnerServiceAccountValue,
  sessionEnvironmentEntryIds,
  sessionRunnerEnv,
  stringifyChromeProfileInitialization,
  stringifyChromeProfileSeed,
  stringifyMcpConfig,
  stringifySyncPolicyExclude,
  terminalCommandEnv,
  waitForOperation,
  waitForCloudRunServiceDeleted,
};
