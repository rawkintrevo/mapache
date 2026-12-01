import {isRemoteVmWorkspace} from "../utils/workspaceProvider.js";
import {APP_ACTIONS} from "../state/appStore.js";
import {friendlyWorkspaceError} from "../utils/friendlyErrors.js";
import {OPERATION_KEYS} from "../utils/operationKeys.js";

export function normalizeCreateWorkspaceSource(payload = {}) {
  const source = payload.source && typeof payload.source === "object" ? payload.source : {};
  const sourceType = String(source.type || payload.source || "blank").trim().toLowerCase();
  if (sourceType === "remote-vm" || sourceType === "remote-libvirt") {
    return {
      ...source,
      type: "remote-libvirt",
      hostId: source.hostId || payload.hostId || "",
      ...(source.guestImageRelease ? {guestImageRelease: source.guestImageRelease} : {}),
    };
  }
  if (sourceType !== "github") {
    if (sourceType === "ssh") {
      return {...source, type: "ssh"};
    }
    return {type: "blank"};
  }

  return {
    ...source,
    type: "github",
    repoUrl: source.repoUrl || payload.repoUrl || "",
    requestedBranch: source.requestedBranch || payload.branch || "",
  };
}

export function createWorkspaceController({
  state,
  dispatch,
  runBusy,
  refreshAll,
  loadSessions,
  loadMcpServers,
  loadGoogleWorkspace = async () => {},
  loadSelectedSessionAccess,
  resetWorkspacePanels,
}) {
  async function refreshWorkspaceList() {
    const data = await state.api.getWorkspaces();
    const previousWorkspaceId = state.selectedWorkspaceId;
    state.workspaces = data.workspaces || [];
    const nextWorkspaceId = state.workspaces.some((workspace) => workspace.id === state.selectedWorkspaceId) ?
      state.selectedWorkspaceId : state.workspaces[0]?.id || null;

    if (nextWorkspaceId !== state.selectedWorkspaceId) {
      dispatch({
        type: APP_ACTIONS.SET_SELECTED_WORKSPACE,
        workspaceId: nextWorkspaceId,
      });
    }
    if (previousWorkspaceId !== state.selectedWorkspaceId) {
      resetWorkspacePanels();
    }
    return state.workspaces;
  }

  async function createWorkspace(payload) {
    return runBusy(async () => {
      let data;
      try {
        const request = {
          name: payload.name,
          source: normalizeCreateWorkspaceSource(payload),
          ...(payload.resources ? {resources: payload.resources} : {}),
          env: payload.env || {},
        };
        if (Array.isArray(payload.environmentEntryIds) && payload.environmentEntryIds.length) {
          request.environmentEntryIds = payload.environmentEntryIds;
        }
        data = await state.api.createWorkspace(request);
      } catch (error) {
        throw new Error(friendlyWorkspaceError(error));
      }
      dispatch({
        type: APP_ACTIONS.SET_SELECTED_WORKSPACE,
        workspaceId: data.workspace.id,
      });
      dispatch({type: APP_ACTIONS.SET_SELECTED_SESSION, sessionId: null});
      resetWorkspacePanels();
      await refreshAll();
    }, "Working...", OPERATION_KEYS.WORKSPACE_CREATE);
  }

  async function deleteWorkspace(workspaceId) {
    const workspace = state.workspaces.find((entry) => entry.id === workspaceId);
    const name = workspace?.name || workspaceId;
    const isRemote = workspace?.source?.type === "remote-libvirt" || workspace?.runtimeProvider?.backend === "remote-libvirt";
    const ok = window.confirm(isRemote ?
      `Permanently delete remote workspace ${name}? This stops the guest, removes its VM and disk, and cannot be undone.` :
      `Delete workspace ${name}? Sessions will be stopped and workspace files will be removed.`);
    if (!ok) return;

    await runBusy(async () => {
      await state.api.deleteWorkspace(workspaceId);
      if (state.selectedWorkspaceId === workspaceId) {
        dispatch({type: APP_ACTIONS.SET_SELECTED_WORKSPACE, workspaceId: null});
        dispatch({type: APP_ACTIONS.SET_SELECTED_SESSION, sessionId: null});
        resetWorkspacePanels({includeMcp: false});
      }
      await refreshAll();
    }, "Working...", OPERATION_KEYS.WORKSPACE_DELETE);
  }

  async function renameWorkspace(workspaceId, payload) {
    const nextName = String(typeof payload === "string" ? payload : payload?.name || "").trim();
    if (!workspaceId || !nextName) return false;
    const currentWorkspace = state.workspaces.find((workspace) => workspace.id === workspaceId);
    const resources = typeof payload === "object" && payload?.resources ? payload.resources : null;

    await runBusy(async () => {
      try {
        const canonicalSessionId = currentWorkspace?.canonicalSessionId || state.selectedSessionId;
        const currentSession = state.sessions.find((session) => session.id === canonicalSessionId);
        const status = String(currentSession?.status || "").toLowerCase();
        const sessionIsRunning = ["running", "ready"].includes(status);
        const sessionNeedsRecovery = currentSession?.agentUiVersion === "pi-web-ui-v1" &&
          (["provision_failed", "update_failed", "stop_failed"].includes(status) || currentSession.resizeOperationState === "failed");
        // Snapshot before saving: subscriptions can replace the recorded resources.
        // Failed runtimes may already record the requested size without applying it.
        const resizePending = ["queued", "running"].includes(currentSession?.resizeOperationState);
        const shouldResize = resources && currentSession && (resizePending || sessionNeedsRecovery || (sessionIsRunning && (
          resources.cpu !== currentSession.resources?.cpu || resources.memory !== currentSession.resources?.memory
        )));
        await state.api.renameWorkspace(workspaceId, resources ? {name: nextName, resources} : nextName);
        if (shouldResize && !isRemoteVmWorkspace(currentWorkspace || {})) {
          await state.api.resizeSession(workspaceId, canonicalSessionId, resources);
        }
        await refreshWorkspaceList();
        if (currentSession) await loadSessions();
      } catch (error) {
        throw new Error(friendlyWorkspaceError(error));
      }
    }, "Saving workspace...", OPERATION_KEYS.WORKSPACE_RENAME);
    return !state.error;
  }

  async function saveMachineConfiguration(workspaceId, payload) {
    if (!workspaceId) return false;
    await runBusy(async () => {
      try {
        await state.api.updateMachineConfiguration(workspaceId, payload || {});
        await refreshWorkspaceList();
      } catch (error) {
        throw new Error(friendlyWorkspaceError(error));
      }
    }, "Saving machine settings...", OPERATION_KEYS.WORKSPACE_RENAME);
    return !state.error;
  }

  async function selectWorkspace(workspaceId) {
    dispatch({type: APP_ACTIONS.SET_ACTIVE_PAGE, page: "workspace"});
    dispatch({type: APP_ACTIONS.SET_SELECTED_WORKSPACE, workspaceId});
    state.sessionModalOpen = false;
    state.sessionEditModalSessionId = null;
    resetWorkspacePanels();
    await runBusy(async () => {
      await loadSessions();
      await loadMcpServers();
      await loadGoogleWorkspace();
      await loadSelectedSessionAccess();
    }, "Working...", OPERATION_KEYS.WORKSPACE_SELECT);
  }

  return {
    createWorkspace,
    deleteWorkspace,
    refreshWorkspaceList,
    renameWorkspace,
    saveMachineConfiguration,
    selectWorkspace,
  };
}
