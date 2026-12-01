"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const {
  CLOUD_RUN_BACKEND,
  COMPUTE_ENGINE_BACKEND,
  REMOTE_LIBVIRT_BACKEND,
  REMOTE_GUEST_DISK_GIB,
  REMOTE_GUEST_MEMORY_MIB,
  REMOTE_GUEST_VCPUS,
  createRuntimeDescriptor,
  instanceName,
  isRemoteLibvirtRuntime,
  normalizeRuntimeDescriptor,
  remoteDiskName,
  remoteGuestName,
  runtimeDescriptorForSession,
  workspaceDiskName,
} = require("./runtimeProvider.helpers");

test("runtime descriptors are stable and backend-owned", () => {
  const descriptor = createRuntimeDescriptor({
    backend: COMPUTE_ENGINE_BACKEND,
    workspaceId: "workspace-1",
    ownerUid: "owner-1",
    region: "us-central1",
    generation: 3,
  });
  assert.equal(descriptor.dataDiskName, workspaceDiskName("workspace-1"));
  assert.equal(descriptor.instanceName, instanceName("workspace-1", 3));
  assert.throws(() => normalizeRuntimeDescriptor({...descriptor, ownerUid: "owner-2"}, {
    workspaceId: "workspace-1",
    ownerUid: "owner-1",
  }), /owner_mismatch/);
});

test("legacy sessions select Cloud Run while stored VM authority remains explicit", () => {
  const legacy = runtimeDescriptorForSession({id: "workspace-1", ownerUid: "owner-1"}, {
    workspaceId: "workspace-1",
    ownerUid: "owner-1",
    region: "us-central1",
  });
  assert.equal(legacy.backend, CLOUD_RUN_BACKEND);

  const vm = runtimeDescriptorForSession({id: "workspace-1", ownerUid: "owner-1"}, {
    workspaceId: "workspace-1",
    ownerUid: "owner-1",
    runtimeProvider: createRuntimeDescriptor({
      backend: COMPUTE_ENGINE_BACKEND,
      workspaceId: "workspace-1",
      ownerUid: "owner-1",
    }),
  });
  assert.equal(vm.backend, COMPUTE_ENGINE_BACKEND);
});

test("invalid stored providers fail instead of silently falling back", () => {
  assert.throws(() => runtimeDescriptorForSession({id: "workspace-1", ownerUid: "owner-1"}, {
    workspaceId: "workspace-1",
    ownerUid: "owner-1",
    runtimeProvider: {version: 99, backend: COMPUTE_ENGINE_BACKEND},
  }), /runtime_provider_descriptor_invalid/);
});

test("remote-libvirt descriptors pin the guest identity and fixed v2 resources", () => {
  const descriptor = createRuntimeDescriptor({
    backend: REMOTE_LIBVIRT_BACKEND,
    workspaceId: "workspace-1",
    ownerUid: "owner-1",
    hostId: "host-1",
  });
  assert.equal(descriptor.guestName, remoteGuestName("workspace-1"));
  assert.equal(descriptor.dataDiskName, remoteDiskName("workspace-1"));
  assert.equal(descriptor.guestImageName, "mapache-remote-guest");
  assert.equal(descriptor.guestImageRelease, "v7");
  assert.equal(descriptor.guestImageVersion, "ubuntu-24.04-v7");
  const selected = createRuntimeDescriptor({
    backend: REMOTE_LIBVIRT_BACKEND,
    workspaceId: "workspace-1",
    ownerUid: "owner-1",
    hostId: "host-1",
    guestImageRelease: "v5",
    guestImageVersion: "ubuntu-24.04-v5",
    guestImageSha256: "a".repeat(64),
  });
  assert.equal(selected.guestImageRelease, "v5");
  assert.equal(selected.guestImageSha256, "a".repeat(64));
  assert.throws(() => normalizeRuntimeDescriptor({...selected, guestImageVersion: "ubuntu-24.04-v7"}), /descriptor_invalid/);
  assert.throws(() => normalizeRuntimeDescriptor({...selected, guestImageSha256: "bad"}), /descriptor_invalid/);
  const retainedWithoutRelease = normalizeRuntimeDescriptor({...descriptor,
    guestImageVersion: "ubuntu-24.04-v5",
    guestImageRelease: undefined,
    guestImageSha256: null,
  });
  assert.equal(retainedWithoutRelease.guestImageRelease, "v7");
  assert.equal(retainedWithoutRelease.guestImageVersion, "ubuntu-24.04-v5");
  const retainedWithDefaultHint = normalizeRuntimeDescriptor({...descriptor,
    guestImageVersion: "ubuntu-24.04-v5",
    guestImageRelease: "v7",
    guestImageSha256: null,
  });
  assert.equal(retainedWithDefaultHint.guestImageRelease, "v7");
  assert.equal(retainedWithDefaultHint.guestImageVersion, "ubuntu-24.04-v5");
  assert.throws(() => normalizeRuntimeDescriptor({...selected,
    guestImageVersion: "ubuntu-24.04-v7",
    guestImageSha256: null,
  }), /descriptor_invalid/);
  assert.deepEqual(descriptor.guestResources, {
    vcpus: REMOTE_GUEST_VCPUS,
    memoryMiB: REMOTE_GUEST_MEMORY_MIB,
    diskGiB: REMOTE_GUEST_DISK_GIB,
  });
  assert.equal(isRemoteLibvirtRuntime(descriptor), true);
  assert.throws(() => normalizeRuntimeDescriptor({...descriptor, hostId: "../other"}), /descriptor_invalid/);
  assert.throws(() => normalizeRuntimeDescriptor({...descriptor, guestName: "unmanaged-vm"}), /descriptor_invalid/);
});
