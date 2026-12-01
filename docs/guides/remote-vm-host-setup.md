# Remote VM host setup

This guide prepares a Linux host for the remote-libvirt provider. The first
supported host versions are Ubuntu 22.04 and 24.04. The command is run locally
on the host with `sudo`; Mapache never needs your sudo password or a copy of
your personal private key.

## Before running setup

1. Register the host in Mapache and save the generated public key as
   `mapache-remote-host.pub`.
2. Download `install.py`, `helper.py`, and `mapache_guest_config.py` from the
   same Mapache release. Inspect the files and verify their release checksums.
3. Verify the host's SSH fingerprint through an independent channel. The
   installer reports the same fingerprint from
   `/etc/ssh/ssh_host_ed25519_key.pub`.

## Install

Run this command from the directory containing the scripts and the public key:

```bash
sudo python3 install.py --public-key ./mapache-remote-host.pub
```

The installer installs the KVM/QEMU/libvirt packages when they are missing,
creates the dedicated `mapache-vm` account, installs the restricted forced
command helper, creates the private `mapache-vm` NAT network, and configures the
managed storage directory. It validates `sshd` before reloading it. It does
not flush the host firewall, restart unrelated guests, replace an existing
network definition, or overwrite an unmanaged account/configuration.
It also installs `cloud-image-utils` for private cloud-init seed disks. Each
workspace seed contains only its own session settings and access tokens; treat
it as sensitive alongside the retained workspace disk. Deletion removes both.

The generated account uses the restricted helper as its login shell, with no
interactive shell or arbitrary command evaluation. Its key can run only the
Mapache helper protocol and local forwarding to the `192.168.250.0/24` guest
network. The helper rejects arbitrary shell commands, paths and guest IDs.
The account joins the `libvirt` group to reach the system management socket;
the root-owned helper and SSH configuration constrain this privileged access.
The root-owned authorized-keys file is mode 0644 so sshd can read the public
key as the managed account. No private SSH key is installed on the host.

## Install the guest image

Build the current `mapache-remote-guest` release using the instructions in
[`scripts/remote-vm-guest/README.md`](../../scripts/remote-vm-guest/README.md),
then use the install block below. The managed account and libvirt's QEMU
user both need read access to the credential-free base image.

Install a new release beside earlier images. The root-owned
`release-catalog.json` selects the stable release by tag and records the
immutable filename; retained disks continue to reference their original
backing image. Do not overwrite, rename, or rebase an image that an existing
QCOW2 overlay references.

The following is the complete operator-side install/check block. It verifies
the sidecar checksum before any privileged write, updates the existing
root-owned helper in place (the forced-command path does not change), installs
the new base alongside existing versions, and finishes with the read-only readiness check:

```bash
set -e
image="$PWD/ubuntu-24.04-v8.qcow2"
manifest="$image.manifest.json"
expected="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["imageSha256"])' "$manifest")"
observed="$(sha256sum "$image" | awk '{print $1}')"
test "$expected" = "$observed"
stage=$(sudo mktemp /var/lib/mapache-vm/images/.mapache-guest-XXXXXX)
sudo install -o root -g root -m 0644 "$image" "$stage"
sudo install -o root -g root -m 0644 "$manifest" "/var/lib/mapache-vm/images/$(basename "$manifest")"
sudo install -o root -g root -m 0644 release-catalog.json /etc/mapache-vm/release-catalog.json
sudo mv -n "$stage" /var/lib/mapache-vm/images/ubuntu-24.04-v8.qcow2
sudo rm -f "$stage"
sudo install -o root -g root -m 0755 helper.py /usr/local/libexec/mapache-vm-helper
sudo install -o root -g root -m 0644 mapache_guest_config.py /usr/local/libexec/mapache_guest_config.py
sudo python3 install.py --check-only --json
```

This block does not stop or reconfigure an existing guest. Retained disks
continue to use their original backing image; rollback is the same block with
the previous matching helper and image, after stopping only a newly created
v8 guest if one exists.

### Enable the guest agent on a retained guest

New v8 guests include `qemu-guest-agent` and the host-local virtio channel.
Existing guests are not changed by installing v8 or updating the helper. To
migrate one retained guest, first take the workspace out of service and stop it
through Mapache, confirm that it is `shut off`, and run the reviewed migration
script with operator sudo:

```bash
sudo python3 scripts/remote-vm-host/migrate-guest-agent.py \\
  mapache-ws-WORKSPACE_ID --dry-run
sudo python3 scripts/remote-vm-host/migrate-guest-agent.py \\
  mapache-ws-WORKSPACE_ID
```

The script edits only that guest's retained QCOW2 overlay with `virt-customize`
to install and enable the package, then adds
`org.qemu.guest_agent.0` to that domain's inactive definition. It preserves the
sentinel/workspace files and the original backing image; it refuses a running
guest, a symlinked disk, an unexpected disk path, or a foreign guest. The
operation is idempotent and leaves unrelated domains and disks untouched. The
required stop, package-maintenance, and restart window needs host operator
sudo; Mapache's restricted SSH helper does not expose this operation.

After the guest is started, verify only the fixed host-local inspection calls:

```bash
sudo python3 scripts/remote-vm-host/verify-guest-agent.py \\
  mapache-ws-WORKSPACE_ID --after-stop-start
```

This runs `guest-ping` and the harmless read-only `guest-get-osinfo` through
local system libvirt. It does not accept arbitrary QEMU Guest Agent JSON and
does not provide `guest-exec` or file operations. A pre-migration guest remains
fully manageable through the DHCP-lease path and reports no guest-agent
channel; do not infer agent availability from an IP lease.

The lifecycle helper creates one 40 GiB thin QCOW2 overlay per workspace under
`/var/lib/mapache-vm/disks/`. It defaults to 2 vCPUs and 8192 MiB and exposes
the host CPU through libvirt's `host-passthrough` mode, including supported
instructions such as `pclmulqdq`. The resize-capable helper applies the
workspace CPU/RAM settings while the guest is off. On start, it also reconciles
this CPU mode for an older managed domain. Installing the updated helper and
stopping then starting a workspace through Mapache updates its domain
definition without replacing or rebasing its QCOW2 disk. It uses the private
`mapache-vm` network, and disables libvirt autostart. Do not rename the image,
copy owner credentials into it, or edit a workspace disk while Mapache owns it.

To verify the installed resize helper on a prepared test host, run
`python3 scripts/remote-vm-host/verify-resize.py` from the repository as a
user with system libvirt access. The check needs 3 free vCPUs, 4 GiB of
available RAM and temporary overlay storage. It creates one disposable domain
and boots its own overlay twice. The guest reports its CPU count, Linux
MemTotal, `pclmulqdq` availability and a sentinel from the previous boot, then
powers off. The script
removes that test domain and its temporary files.

## Verify readiness

The check is read-only and emits machine-readable status:

```bash
python3 install.py --check-only --json
```

`ready: true` requires KVM, libvirt, the required commands, the managed NAT
network, the storage path, and a verified QCOW2 for the catalog's stable
release. A missing `/dev/kvm`, inactive libvirt service, missing `virsh`,
missing release sidecar, or checksum mismatch is an actionable failure. The
response reports `stableRelease`, `selectedImage`, and
`selectedImageVerified`; the host fingerprint and capacity fields are safe to
copy into the Mapache setup form. No private key is printed.

Re-running the install command is supported. The managed public key is added
only once, retained guest disks and unrelated libvirt resources are preserved,
and a changed unmanaged file causes a visible refusal instead of an overwrite.
Host removal is rejected while a workspace or cleanup operation still
references this host.

## Troubleshooting readiness

Use the JSON check to distinguish setup from connectivity failures:

```bash
python3 install.py --check-only --json
```

`kvmAvailable: false` means the machine cannot run the isolated guest (often
because `/dev/kvm` is unavailable); do not register it as ready. A missing
`virsh`, inactive libvirt service, missing managed NAT network, or missing
storage path must be repaired with the matching installer release and then
checked again. A host-key mismatch is a trust failure: stop, verify the
fingerprint independently, and use the Mapache host page to retry verification;
never replace the pinned fingerprint just to make a test pass.

If a live canary loses SSH or the gateway, leave the workspace in its visible
pending/error state and retry the provider operation after connectivity is
restored. Do not remove the managed network or guest disk manually. Offline
deletion is retried by the provider and must be confirmed by the final host
inventory before the canary is considered clean.

## Revoke access

Remove the generated public-key line from the managed account's
`/etc/mapache-vm/authorized_keys`, then remove or disable the host in Mapache.
The app revokes its private key reference and will not create new tunnels. Do
not delete the host's libvirt network or guest disks while workspaces still
reference them; workspace deletion queues verified helper cleanup and keeps an
offline deletion pending for retry.


## Routine host configuration updates

`install.py` is for initial host setup. Use `update.py` for subsequent helper and
cloud-init configuration updates, from a reviewed release checkout on the host:

```bash
git pull --ff-only
sudo python3 scripts/remote-vm-host/update.py --dry-run
sudo python3 scripts/remote-vm-host/update.py
```

The updater only manages `/usr/local/libexec/mapache-vm-helper` and
`/usr/local/libexec/mapache_guest_config.py`. It validates Python syntax, saves
replaced files in a private backup, and reports readiness using the existing
installer check. Keep the reported backup ID for an explicit rollback:

```bash
sudo python3 scripts/remote-vm-host/update.py --rollback BACKUP_ID
```

Re-running an unchanged update is safe. The updater does not install packages,
modify SSH/network configuration, replace QCOW2 images, alter guest disks, or
restart guests. New cloud-init settings apply to newly provisioned guests;
existing guests are not retroactively changed. A failed readiness check can
reflect an existing host problem: inspect the report rather than assuming a
configuration rollback will repair libvirt or networking.

Image upgrades are a separate operator action. If a release changes the helper's
default image version, stage that image before updating the helper; configuration
updates never download or activate image files themselves.
