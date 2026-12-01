# Remote-host VM workspaces

This page defines the contract for the remote-libvirt workspace provider under
#630. Host registration, the lifecycle adapter, the host helper, and the
authenticated gateway are implemented behind explicit provider dispatch. Guest
connection materialization is implemented below; the integrated workspace
creation and lifecycle UI is now covered by child #642. The real-host rollout
remains the separate #643 gate. Existing Cloud Run, Compute Engine, and
retained SSH providers are unchanged.

The host registry portion is implemented by `functions/remoteHost.service.js`
and the authenticated API route composition in `functions/apiRouteManifest.js`,
`functions/apiRoutes.helpers.js`, `functions/apiDispatch.helpers.js`, and
`functions/apiHandlers.helpers.js`. Workspace admission validates this
owner-scoped registry and requires a ready host before creating a remote
provider descriptor.

The host bootstrap portion is implemented by the versioned pair
`scripts/remote-vm-host/install.py` and `scripts/remote-vm-host/helper.py`, with
the seed renderer in `scripts/remote-vm-host/mapache_guest_config.py`.
The installer supports Ubuntu 22.04 and 24.04, writes only files carrying the
Mapache marker (or the exact managed libvirt network definition), and reports
readiness with `--check-only --json`. It refuses an unmanaged account, helper,
SSH configuration or network definition instead of overwriting it.

The managed account uses the root-owned helper itself as its login shell:
sshd's exact forced-command invocation is accepted without shell evaluation.
The account belongs to `libvirt` for the system socket; this is privileged host
management access, so the helper and SSH restrictions are the authorization
boundary and must remain root-owned. No sudo grant is installed. The public
authorized-keys file is root-owned and readable (0644), while private transport
keys remain server-side. `PermitOpen` enumerates guest addresses .2 through
.254 because OpenSSH does not expand host globs. Installation starts libvirtd
before querying networks, defines a missing managed network, and starts an
inactive one; repeating setup preserves active guests and networks.
Managed storage directories use mode 0711 so libvirt's QEMU user can traverse
them without directory listing access; disk file permissions govern content
access. The credential-free base image is root-owned and readable by QEMU.

`functions/remoteHost.connection.js` implements the registry connection test
using the bundled `ssh2` client (no system SSH binary required). It connects to
an already validated IP. An unconfirmed host returns only its Ed25519
fingerprint and is disconnected before authentication; a changed key is
rejected before authentication. After confirmation, the helper must report an
active managed network, KVM, a readable base image, and valid capacity. Old
helpers without the readiness field require reinstalling the matching helper.
Existing PKCS8 Ed25519 private keys are converted in memory to OpenSSH format
without changing their public keys or persisting temporary key files. The
connection has a bounded deadline and helper output limit; command stderr and
private key material never reach the client. Deploy the API Functions revision
for this change; no Cloud Run runner image revision is needed.

The authenticated `/app` host surface is implemented in
`src/components/remoteHosts/RemoteHostsPage.jsx` and
`src/controllers/remoteHostsController.js`. It is intentionally limited to
one host in v1 and supports registration, copyable public-key/setup directions,
readiness testing, explicit SSH fingerprint confirmation, retry after setup or
connectivity failures, and safe removal. The controller fences requests by
owner identity and clears state on sign-out. Workspace creation links to this
surface. The modal admits creation only when the owner-scoped host is ready and
sends its stable `hostId`; setup and retry remain in the host surface.

## Product boundary

The existing authenticated `/app` remains the entry point. Workspace creation
offers `VM on remote machine` beside `Blank` and `GitHub`.
Remote VM workspaces always start blank. They do not have GitHub workspace
source metadata or managed clone/branch/commit behavior; a user can clone a
repository from pi-web-ui's own terminal.

The first release admits one registered host per Firebase UID. Records still
use a stable `hostId`, so lifting that admission limit later does not change
workspace identity. The host is a Linux machine with KVM/QEMU/libvirt and an
internet-reachable SSH service. The initial host setup targets Ubuntu 22.04;
that host operating-system choice is independent of the Ubuntu 24.04 LTS guest
image. Each workspace owns one retained guest and one retained thin-provisioned
40 GiB QCOW2 disk. Guests default to 2 vCPU and 8 GiB RAM. Disk growth,
multiple hosts, backups, and scheduled/idle runtime policies are
follow-up work.

Workspace creation and **Edit workspace** accept 1–64 virtual CPUs and
1–256 GiB RAM in whole units, subject to host capacity. The workspace API
stores the desired pair in `resources` and checks host reservations with
headroom. Saving changes leaves a running guest online. Stop it and then
start it through Mapache to apply the new size. A stopped guest applies
changes on its next start. Admission checks capacity again at start, freezes
the requested size on the operation, and reserves it across offline retries.
The helper redefines only CPU and memory in the inactive domain XML and uses
libvirt `host-passthrough` CPU mode so supported host instructions such as
`pclmulqdq` are available to the guest. The worker checks both resource values
again after boot. The retained disk and VM identity survive the change. An
updated helper reconciles this CPU mode on the next stop/start of an existing
managed guest.

Install the matching root-owned host helper before enabling custom sizes.
Existing hosts with an older helper still support the default pair. Deploy
`reconcileRemoteVmOperation`, `provisionQueuedSession`, `vmGatewayResolve_v2`,
`remoteVmCredentials_v2` and `resizeQueuedSession` before `api` so all consumers
accept the new descriptor and use workspace settings for remote resizes.
The guest image and gateway do not require a new revision.

The guest workspace account can use passwordless `sudo` to install packages.
This grants guest root to both terminal commands and agent processes running as
`mapache`. To roll out the change, update the host's installed
`/usr/local/libexec/mapache_guest_config.py`, then stop and start the workspace
through Mapache so cloud-init applies the new seed to its retained disk.

The terminal hostname comes from the owning workspace name on create or start.
The lifecycle worker lowercases the name, replaces runs of non-ASCII-label
characters with a hyphen, trims edge hyphens and limits it to 63 characters.
An empty result uses the managed guest ID. The host advertises support on
guest inspection and writes the hostname into NoCloud metadata. Libvirt domain,
disk and seed paths still use the stable workspace-derived ID. Older helpers
continue to receive the original configuration. To enable friendly hostnames
on an existing host, install the updated seed renderer first and then the host
helper. Stop and start the workspace through Mapache to apply its current name
to the retained guest. No image rebuild is required.

The guest runs the existing pi-web-ui experience, including its native
terminal. Mapache does not add a second terminal surface. Guest services have
no public listener; browser traffic uses the authenticated gateway and the
host's SSH transport.

### Shared Chrome window

The v4 image starts one sandboxed Chrome desktop alongside pi-web-ui. From
the upper-right workspace toolbar, select the Chrome icon with the up-right
arrow to open that display in a new tab. From pi-web-ui, select **Chrome** to watch the agent, type, click, or sign in.
**Open Chrome** opens the same display in a separate tab. Return to **Agent**
to use the native terminal. Closing either viewer leaves Chrome running.
The agent's managed `chrome-devtools` MCP server attaches to the same Chrome
process over guest loopback. Chrome uses the VM's normal outbound network.

The SSH relay carries viewer assets and VNC WebSocket input under the signed
workspace agent path. The guest checks the owner, workspace, session, boot,
generation and current broker admission. The existing relay rechecks authority
on live sockets. Xvfb uses a Unix socket, and CDP and x11vnc use loopback.
The profile lives at `/var/lib/mapache/workspace/browser/profile`. The
retained disk preserves it across a stop/start. The guest runner sends
`Browser.close` before stopping X so Chrome flushes even newly written
login cookies. The guest browser runs separately from the system D-Bus
shutdown notification so logind cannot preempt that flush. The v4 desktop runs inside
the existing 2-vCPU, 8-GiB guest with Openbox and no taskbar. In the #645
isolated KVM canary, Chrome, Xvfb, x11vnc and Openbox together used about
470 MiB of proportional memory with one local form open. This is an idle
measurement. Browsing workload and tab count affect memory use.

Install v7 beside earlier images and update the managed helper. On start,
the helper inspects the running domain's actual QCOW2 backing image. Only
a v4-, v5- or v7-backed guest receives a viewer URL. Earlier disks can continue using
pi-web-ui. Deploy the API, provisioning worker and remote operation reconciler
together, plus Hosting for the viewer control. The SSH gateway needs no update.
See [host setup](./guides/remote-vm-host-setup.md) for installation.

## Ownership and records

Firebase Auth UID is the owner boundary. Every host, workspace, session, tunnel
route, operation and secret lookup is checked against the authenticated UID;
Firestore client rules must not permit client writes to provider authority.

The control plane owns these logical records (exact collection names may be
introduced with the implementation):

| Record | Required fields and invariants | Secret policy |
| --- | --- | --- |
| `remoteHosts/{hostId}` | `ownerUid`, display name, address, SSH port, managed username, pinned host-key fingerprint, setup version, readiness state, capacity snapshot, created/updated timestamps, removal tombstone | No private key or credential body in client DTOs. |
| `users/{uid}/private/remoteHosts/{hostId}` | Host SSH private key reference, key version, revocation state and server-only secret metadata | Stored/read only by the backend secret boundary; never returned to browser, guest, logs or URLs. |
| `workspaces/{workspaceId}` | Existing workspace fields plus `source.type=remote-libvirt`, `source.hostId`, `runtimeProvider.backend=remote-libvirt`, desired CPU and memory, provider state, desired/applied config versions and deletion tombstone | Only IDs and redacted status are public. |
| `workspaces/{workspaceId}/sessions/{sessionId}` | Runtime generation, guest identity, access generation, tunnel route reference, lifecycle state and operation reference | Browser/session tokens are short-lived and audience-scoped. |
| `remoteVmOperations/{operationId}` | UID, workspace/host IDs, operation kind, idempotency key, state, attempt, timestamps, worker lease, safe error code and provider generation | Never include private keys, raw SSH output or arbitrary command text. |
| `remoteVmRoutes/{routeId}` | Owner/workspace/session IDs, host/guest target selected by the backend, runtime/access generation, expiry and gateway status | The browser receives a signed access URL, never a target address or forwarding authority. |

Host and guest identities are backend-generated from the owning IDs. A browser
cannot choose a VM name, disk path, guest address, forwarding port, host
command, generation, or secret. Host administrators may inspect their own
guests through the host, but an app request cannot inspect another Firebase
owner's records or an unmanaged host resource.

## Provider and operation contract

The provider name is `remote-libvirt`; it is distinct from `ssh` (a shell
session on an existing machine) and `compute-engine` (Google-managed VM
provisioning). The eventual provider adapter belongs behind the existing
runtime-provider composition boundary in focused modules; `functions/index.js`
and `src/main.js` remain composition roots. Provider dispatch must be explicit:
an error from remote-libvirt never falls back to Cloud Run, Compute Engine or
legacy SSH.

Authenticated API calls create bounded operation records and return an
operation ID when SSH/libvirt work can outlive the request. A worker claims the
record with a lease, executes only the narrow host helper command allowed for
that host, records the observed result, and can safely resume after process
loss. Repeated requests with the same idempotency key return the existing
operation. A lost SSH response is always reconciled by inspecting the backend's
owned guest and disk identity before retrying a side effect.

The implemented host registry endpoints are `GET /api/remote-hosts`,
`POST /api/remote-hosts`, `GET|PATCH|DELETE /api/remote-hosts/{hostId}`, and
`POST /api/remote-hosts/{hostId}/test`. They are behind the same Firebase Auth
and allowlist gate as the rest of `/api`. Registration returns the generated
public key and setup metadata only. A host-key fingerprint can be pinned only
with an explicit confirmation flag; a connection test with no pin reports the
observed fingerprint for owner verification and does not trust it implicitly.
The private key is stored in the backend-only Firestore private subtree and is
deleted on removal. The host registry never starts or deletes a guest; lifecycle
operations use the separate `remoteVmLifecycle.service.js` adapter.

New remote workspace admission is controlled by the backend-only
`REMOTE_VM_ADMISSION_ENABLED` Functions environment value. It defaults to
`false`; `GET /api/remote-hosts` returns the resolved
`remoteVmAdmissionEnabled` value beside the owner-scoped host list so the
creation modal can fail closed while the value is loading or disabled. The
workspace service checks the switch before looking up a host or writing a
workspace, and accepts both `remote-vm` and `remote-libvirt` aliases only when
the switch is `true`. The switch is not consulted by host management, gateway
access, credential renewal, lifecycle start/stop, queued reconciliation, or
deletion, so turning it off is a creation-only rollback. Deploy the Functions
reader/enforcement with the value `false`, canary it by setting the value to
`true`, and roll back by deploying the value `false` again; no existing remote
workspace or retained disk is migrated.

V1 lifecycle states are `provisioning`, `starting`, `running`, `stopping`,
`stopped`, `unreachable`, `error`, and `deleting`. `unreachable` means the host
or tunnel cannot currently be inspected; it does not mean the guest was
deleted. A deletion tombstone fences new work and stale workers. Deletion is
complete only after the host helper confirms that the owned guest and disk are
gone. If the host is offline, deletion remains pending and is retried. Host
removal is rejected while any workspace or cleanup operation references it.

Capacity admission is performed on the host before provisioning and is reserved
for the operation. It checks CPU, memory and real free storage with headroom;
the 40 GiB virtual limit is not a promise that 40 GiB of host storage is free.
Thin-disk exhaustion is surfaced as an error. Reservations are released only
after the operation reaches a terminal state or verified cleanup.

### Lifecycle implementation (child #639)

`functions/remoteVmLifecycle.service.js` owns the remote guest state machine.
Each request creates a deterministic operation ID from owner, workspace, kind,
and idempotency key in `remoteVmOperations/{operationId}`. A transaction checks
the owner, host readiness, workspace tombstone, fixed guest identity, and host
capacity before reserving the requested CPU, RAM and 40 GiB of disk. Reservations are stored
per workspace so stop and verified delete can release exactly the owning entry;
the transaction never performs a read after its callback returns.

Workers claim an operation lease and use only the managed `mapache-vm` helper
actions (`inspect`, `capacity`, `create`, `resize`, `configure`, `start`, `stop`, `destroy`). A lost SSH response is
resolved by inspecting the deterministic guest and disk before any side effect
is retried. Host errors produce `unreachable` and retain the workspace and
guest; the Firestore trigger retries the same operation after reconnect. Delete
sets a tombstone before remote cleanup and marks the workspace deleted only
after a final `inspect` proves the guest is absent. A stale create/start worker
cannot pass the descriptor generation or tombstone fence.

Remote guests use explicit `autostart=disabled` state. Browser closure and the
legacy idle/scheduled reconcilers do not stop a remote guest; manual stop/start
and workspace deletion are the only v1 power transitions. The lifecycle adapter
dispatches only for `runtimeProvider.backend=remote-libvirt`; provider errors
never fall back to Cloud Run, Compute Engine, or SSH.

Lifecycle helper commands use the same bundled SSH client as host connection
testing. Each operation resolves and validates the host address again, connects
to that validated IP, and pins the Ed25519 key before authentication. Actions
and managed guest names are validated before sending a command. The 45-second
deadline and bounded output prevent indefinite worker waits; disk-full errors
are returned as a safe code without host paths. This path does not require
system `ssh`/`ssh-keyscan` binaries or temporary private-key files. Deploy API,
provisioning, lifecycle-operation, and cleanup Functions that load this module
when changing it; no guest image revision is required.

### Authenticated gateway implementation (child #640)

`vm-gateway/` is the separately deployed `mapache-vm-gateway-v2` Cloud Run
relay. The browser receives a short-lived `agent` token from
`functions/preview.service.js` and opens `/workspaces/{workspaceId}/agent/`
and its child asset/API/WebSocket paths on the gateway origin.
`functions/vmGatewayResolve.service.js` is an IAM-only
`vmGatewayResolve_v2` resolver; it verifies the signed token, owner/workspace
binding, running runtime generation, ready host, pinned host fingerprint, and
the fixed `192.168.250.x:8080` guest runner endpoint. It returns a bounded relay
authority to the gateway, never to the browser. The private host key is used
only inside the server-to-server resolver/relay path and is never logged or
forwarded to the guest.

The resolver converts existing PKCS8 Ed25519 keys to OpenSSH format in memory
for the gateway's bundled SSH client and resolves the host to a validated public IP
on each authorization. The client verifies the pinned fingerprint before
authentication. A changed host-key pin closes an existing relay at its next
authorization check. Deploy both `vmGatewayResolve_v2` and the gateway image
when changing this transport contract; session runner revisions are unchanged.

The relay opens pinned SSH forwarding channels to the managed host, strips
browser credentials and forwarding headers, and injects the short-lived access
cookie on the private guest request. HTTP bodies and WebSocket frames stream
with backpressure. A five-minute bounded reauthorization loop for remote SSH routes closes a route
when the host, guest, owner, session, generation, or deletion state changes;
gateway/SSH loss closes the route without stopping the guest, and the client
must request a fresh access URL. The legacy Compute Engine route remains an
explicit direct-target branch; remote-libvirt errors never fall back to it.
For an authorized remote guest GET containing `mapache_access`, the gateway
sets a Secure, HttpOnly, SameSite=None cookie scoped to
`/workspaces/{workspaceId}/agent` and redirects
to the same URL without the token. This permits the following asset and
WebSocket requests to authenticate. The bootstrap redirect preserves only the
parent origin with `Referrer-Policy: strict-origin-when-cross-origin`, which
allows the embedded pi-web-ui to emit its readiness message without exposing
the token-bearing URL as a referrer. Invalid tokens never set a cookie; every
subsequent request still checks current session authority and token expiry.
The resolver also requires the URL workspace to equal the signed token's `wid`;
namespaced paths cannot select legacy Compute routes. `vm-gateway/workspacePaths.js`
strips the public prefix only on the private guest hop. It rewrites the small
HTML entry document's root asset links and inserts its workspace base URL so
upstream `appUrl`/`appWsUrl` requests retain the namespace. Vite's compiled preload
helper still embeds the build-time `/agent/` base: a focused rewrite of its
return-prefix expression scopes lazy JS/CSS preload requests as well. CSS asset
`url(/agent/...)` references are scoped too. Entry HTML and static JS/CSS assets
are requested uncompressed and bounded to 1 MiB and
8 MiB respectively. API bodies and streamed content are not rewritten. Changes
to the upstream bundler require rechecking lazy terminal loading with no legacy
`/agent` cookie present. Guest redirects under `/agent` retain the public prefix and
upstream cookies cannot overwrite the gateway cookie. Browser local storage is
still origin-scoped; the namespace isolates routing authority, not browser origins.
Existing unprefixed URLs remain accepted for deployment compatibility; refresh
access URLs to obtain isolated paths. Deploy the gateway image and resolver
before the API URL producer. Roll back the API producer first if necessary;
leave namespace-capable readers deployed until existing URLs expire. No guest
image or standard runner revision is needed for this change.
Remote access tokens also carry the current `agentRuntimeBootInstanceId`.
The resolver requires an exact match and returns that boot identity for ongoing
route renewal. Disk/provider generation is retained across ordinary restarts,
so it cannot substitute for the boot fence. Old and bootless tokens are rejected;
clients obtain a fresh access URL after the API/resolver deployment or restart.
Deploy the API signer before enabling the resolver's required boot check;
the existing resolver already accepts the additional claim. The boot fence
requires Functions updates only. Cookie bootstrap requires the gateway image
revision described above.
The gateway pools authenticated SSH connections by host, username, pinned key
fingerprint and transport public-key digest (independent of private-key
serialization). Each authorized HTTP/WebSocket request
gets its own forwarding channel and retains its own expiry/revocation checks.
Idle connections close after 30 seconds. Asset bursts therefore share a
handshake instead of exhausting the host's unauthenticated SSH connection limit.
The private hop uses HTTP, so its synthesized Origin uses HTTP as well; the
resolver validates the public HTTPS origin before forwarding. Rejected upgrade
responses close with a denial instead of leaving the browser handshake pending.

For a workspace-scoped signed GET to `/runner/health`, the proxy validates
the Hosting origin, resolves the signed workspace token, and forwards the
request to the guest without a cookie bootstrap redirect. The response allows
credentialed reads from that specific parent origin.

Deploy the resolver with `firebase deploy --only functions:vmGatewayResolve_v2
--project pi-agents-cloud`. Build and deploy `vm-gateway/Dockerfile` to the
existing `mapache-vm-gateway-v2` service with
`VM_GATEWAY_RESOLVER_URL=https://us-central1-pi-agents-cloud.cloudfunctions.net/vmGatewayResolve_v2`,
the `mapache-vm-gateway-v2@pi-agents-cloud.iam.gserviceaccount.com` identity,
and public ingress for the signed browser origin. The relay image includes
only the SSH transport and Google ID-token client; it has no Firestore or
secret-store authority. Keep the gateway host in the
`VM_WORKSPACE_GATEWAY_HOSTS` Functions environment variable.

## Host trust and bootstrap

The backend generates a dedicated SSH keypair for each owner/host registration.
The UI shows only the public key and a one-time, inspectable `sudo` setup
command. The user downloads the matching `scripts/remote-vm-host/install.py`
with `helper.py` and `mapache_guest_config.py`, inspects them, and runs
`sudo python3 install.py --public-key ./mapache-remote-host.pub`. The user then
explicitly verifies the host fingerprint. The helper account may manage
only Mapache-owned libvirt guests, disks and the private NAT network; it is not
an arbitrary root shell. Re-running setup must preserve unrelated VMs, disks,
firewall rules and SSH access.

The operator-facing steps and revocation procedure are in the
[Remote VM host setup guide](./guides/remote-vm-host-setup.md).

The backend pins the verified host key and rejects changed keys. Revoking a host
removes its app-side secret authorization and shows host-side key removal
directions; it does not delete guests implicitly. Address validation and
connection-time resolution reject loopback, metadata, private control-plane and
other disallowed relay targets. The host's existing port 22 is sufficient; no
guest port is opened to the internet.

Address checks use Node's IP subnet matcher so IPv4-mapped IPv6 literals and
hexadecimal encodings cannot bypass loopback, private, or metadata exclusions.
Connection-time resolution validates literal IPs as well as every DNS answer;
a mixture of public and prohibited answers is rejected rather than selecting
one. Resolver, API, and lifecycle worker deployments must share this validator.

## Guest storage and networking

The host helper creates one private NAT/libvirt network and one QCOW2 disk per
workspace. The guest's workspace, home/tool installations, pi-web-ui state and
agent history remain on that disk across stop/start. Runtime locks, sockets and
other process state are recreated on boot. There is no Cloud Storage
checkpoint/upload loop on this provider, and no disk is attached to two guests
at once. The guest image is versioned and integrity-pinned; changing the image
version affects new guests or an explicit migration, never an existing disk by
surprise.

Guest XML omits graphics devices for the headless v1 guest; `graphics
type="none"` is not a valid libvirt device. Validate generated definitions with
`virt-xml-validate <domain.xml> domain` on the prepared host. Guest address
discovery uses libvirt's DHCP lease source on the managed network, since the
base image does not install a QEMU guest agent. A missing lease remains a
missing address and must not be replaced with an assumed guest IP.

The guest exposes its pi-web-ui HTTP and WebSocket service only to the private
host network. The gateway route is backend-authored from the host, guest and
session records. It is never accepted from a browser request. The canonical
runner health path remains `/runner/health`; `/healthz` is not an alias or
fallback.

### Versioned guest image (child #638)

Before starting a guest, the lifecycle worker reads the owning session and
constructs an allowlisted configuration in `remoteVmGuestConfig.helpers.js`.
Only the session ID, owner/workspace identity, generation/boot identity,
browser/shutdown secrets, and the fixed credential broker URL are included.
The configuration travels over SSH stdin, never command arguments or operation
records. The `configure` helper refuses a running VM and uses `cloud-localds`
to atomically install a mode-0640 NoCloud seed ISO beside the disk. An opaque
configuration hash makes retries idempotent. Changing configuration on a live
guest first stops it; the retained filesystem is preserved.

Cloud-init installs a root-only `guest.env` and a network setup unit that
selects the private DHCP address on each boot before starting the runner on
port 8080. A new configuration changes cloud-init's instance ID. Host startup
waits for a DHCP lease, and the worker verifies the configured identity before
marking the guest running. The broker continues to require the session's
running state, generation, and boot identity. Host deletion removes seed,
configuration marker, and disk even after an interrupted domain undefine.
Reinstall all three host scripts and use the updated guest bootstrap that
accepts the full managed address range. Deploy API and both provisioning and
remote-operation workers together; existing Cloud Run runners do not need
new revisions. Live guest boot and broker readiness remain the rollout gate.

The checked-in `scripts/remote-vm-guest/manifest.json` defines the
`mapache-remote-guest` release contract. The current stable tag is `v7`,
backed by Ubuntu 24.04 LTS amd64, 2 vCPU, 8192 MiB RAM, and a 40 GiB
thin-provisioned QCOW2 disk. `build-image.py` verifies the dated Ubuntu cloud
image SHA-256 before producing a standalone QCOW2, validates an immutable
`remote-vm-runner` payload, and records a sidecar manifest with the base,
upstream digest, guest release tag, payload provenance, and output hash. The
VM packaging entry point requires a content-addressed
`remote-vm-runner@sha256:...` image; mutable tags are not accepted.

`release-catalog.json` is the host-owned selector. It maps the stable guest
name and release tag to an immutable local QCOW2 filename and retains v4/v5/v6
compatibility entries for inspection and rollback. The helper verifies the
selected file before creating a new overlay; existing overlays continue to use
the backing path recorded in their domain XML. Promotion or rollback changes
the selector only and never renames, replaces, or rebases a live backing
image.

The payload reuses the pinned `pi-web-ui-v1` runtime and session runner, so the
guest has the existing pi-web-ui experience and native terminal protocol. The
guest systemd unit binds the runner to the lifecycle-assigned
`192.168.250.x:8080` address, keeps pi-web-ui's upstream child on
`127.0.0.1:8787`,
and starts one connected Chrome desktop. The bootstrap fails closed for a public/loopback
listener, an unexpected retained-disk root, an unsupported runtime version, or
missing payload files. `/etc/mapache-vm/guest.env` is written only after guest
creation; no owner, host, Firebase, model-provider, or SSH credentials are
baked into the image.

The durable guest roots are `/var/lib/mapache/workspace/{home,workspace,agent,
credentials,uploads,caches}`. They remain on the retained disk across stop,
start, and reboot; sockets, PID files, and other process state are recreated.
The image starts a blank workspace and seeds no repository metadata. The 40 GiB
value is virtual capacity, not promised host allocation: QCOW2 metadata and the
guest filesystem consume some space immediately and allocation grows with
writes. An image-version change applies only to new workspaces unless a future
explicit migration is approved; existing disks are never silently rebased.
Image construction requires `qemu-img`, `virt-customize`, and a KVM-capable
libvirt host. The real boot, authenticated readiness, and reboot-persistence
proof is part of #643.

## Authenticated gateway and SSH transport

The gateway authenticates the Firebase owner/access policy, workspace/session
binding, current runtime generation and short-lived audience-scoped browser
token before opening a route. The gateway then uses the server-side SSH
credential to reach the approved host and the host's private guest target.
Browsers receive an HTTPS origin or signed access URL, never a raw guest IP,
SSH key, host helper command or arbitrary forward target.

HTTP bodies and WebSocket frames stream with backpressure. Long-lived
connections reauthorize periodically, expire at a bounded deadline and close
when a route, generation, host key or owner grant changes. The client reconnects
with a fresh signed URL. Gateway and SSH reconnects do not start or stop a
guest. Dead routes and leases are released after bounded retry/backoff, and
deployment must record connection, concurrency and cost limits for the chosen
gateway service.

The route accepts only the backend-selected pi-web-ui service and approved
runner paths. It rejects caller-supplied hosts, ports, DNS names, metadata
addresses, cross-owner workspace IDs and stale generations. Negative tests must
cover SSRF, origin confusion, token replay, host-key replacement, tunnel loss,
gateway restart and WebSocket expiry. No public guest service is part of this
design.

### Existing connection broker implementation (child #641)

`functions/remoteVmCredentials.service.js` exposes the token-gated
`remoteVmCredentials_v2` broker used by remote guests. A guest signs a
six-minute `remote-credentials` token with its session browser-access secret;
the broker re-reads the owner/workspace/session records and fences the request
by the current remote runtime generation and boot identity before returning
material. It returns only the selected Pi/provider entries, selected generic
environment values, the normalized workspace MCP configuration, and a
short-lived Google access token plus its existing refresh metadata. It never
returns the host SSH key, Firebase/GCP credentials, Google refresh token, or
another owner's entries.

`session-runner/lib/remoteCredentials.service.js` fetches this response before
runner startup, applies the bounded environment and MCP configuration, and
hands the selected Pi entries to the existing `workspaceAuth` materializer.
Google renewal continues through the existing private Unix-socket broker, so
the embedded pi-web-ui process receives neither the remote broker URL nor the
session/browser or shutdown credentials. A stopped/restarted session receives
a new generation/boot fence; rotation, revocation, an expired connection, or a
broker failure produces an actionable startup/materialization error rather
than falling back to another account. The guest bootstrap exports only the
workspace-scoped runtime identity and broker URL from `guest.env`; host
transport keys are never written there.

## Existing connections and authority

Remote guests reuse the existing owner-scoped connection catalog. The
implementation must inventory and preserve these classes: Pi/provider auth
(`users/{uid}/private/agentAuth` and selected entries), generic environment
keys, workspace MCP definitions, Google Workspace bindings and tokens, and
GitHub account connections used by tools inside a blank workspace. Connection
selection remains ID-based and secrets are materialized through the existing
backend/broker patterns. A remote workspace does not create a second account
store and does not turn GitHub connections into a managed GitHub workspace
source.

The host SSH key is a transport credential, not an agent credential. It must
never be copied into the guest or exposed to pi-web-ui. Guest bootstrap receives
only the short-lived, workspace/session/generation-scoped material needed to
materialize selected connections. Revocation and rotation deny old generations
and are reflected on the next bounded refresh or restart. Missing or expired
connections fail visibly; they do not silently select another owner's values.

## Child issue ownership

The v1 work is deliberately split so each ticket has one owner boundary:

| Issue | Owns |
| --- | --- |
| #635 | Owner-scoped host registry, generated keys, pinned trust and secret redaction |
| #636 | Versioned Ubuntu host bootstrap, narrow helper and readiness checks |
| #637 | Host setup UI, setup directions, fingerprint verification and status |
| #638 | Ubuntu 24.04 guest image, pi-web-ui/native terminal and retained disk paths |
| #639 | Remote libvirt lifecycle, capacity reservation, idempotency and deletion |
| #640 | Authenticated HTTP/WebSocket gateway and SSH relay/reconnect behavior |
| #641 | Reuse of existing Pi auth, environment, MCP, Google and GitHub connections |
| #642 | Existing `/app` workspace creation, list, lifecycle and capability UI (implemented) |
| #643 | Rollout gate, real-host QA, deployment, rollback and release evidence |

Deferred policies, disk growth, multiple hosts,
backups/recovery and image slimming are tracked under #633. No child ticket
may change Blank, GitHub, legacy SSH or Compute Engine behavior as an incidental
way to implement remote-libvirt.

## Verification and rollout

Guest payload extraction rewrites the npm Pi launcher symlink for the
payload's relocated module directory and excludes ssh2's test fixtures.
The builder uses `virt-resize` to expand the pinned image's root partition
and filesystem before installing the payload, and creates all durable
directories before systemd enters the runtime working directory.
The guest also exposes `/workspace` as a symlink to the retained workspace
directory, matching the managed pi-web-ui project root without duplicating data.
It reinstalls BIOS GRUB and regenerates the menu after resizing: GPT partition
renumbering otherwise leaves an obsolete GRUB prefix and stops at rescue mode.
The v1 image masks unused Snap services so network-dependent Snap seeding cannot
block cloud-final. The runner retries startup every five seconds without a
systemd start-rate cutoff, allowing the credential broker and session state to
become available after guest boot.
The image validator rejects saved credential filenames and private-key
material while allowing dependency source filenames and documentation that
only illustrate key headers. With Snap Docker, extract into a non-hidden
directory under the current user's home; `/var/tmp` may be inaccessible to
the Docker client. These preparation changes affect the remote guest image
only and do not require a Cloud Run runner revision.

On Ubuntu, supermin may fail if the selected `/boot/vmlinuz-*` is readable
only by root. Diagnose with `libguestfs-test-tool`. An operator can copy that
specific kernel to a readable build directory with `sudo install -m 0644`;
set `SUPERMIN_KERNEL` to that copy and `SUPERMIN_MODULES` to its matching
`/lib/modules/<version>` directory when invoking the builder. This avoids
changing permissions on the installed boot kernel.

Contract verification is documentation/link checking plus review against the
current runtime-provider dispatch, Firebase ownership rules, credential
materialization and gateway authorization. Implementation tickets add unit and
integration tests before the release ticket performs a real isolated-host
canary. The feature remains behind an admission flag until the canary proves
owner isolation, persistence across stop/start, tunnel reconnect, duplicate
operation recovery, offline deletion recovery, no public guest ports and
preservation of unrelated host VMs. Existing Cloud Functions deploy commands
must use `--project pi-agents-cloud` and the mandated service accounts.

### Release-gate runbook (#643)

Remote guest startup initializes `.mapache-vm-disk.json` before starting the
runner. `session-runner/lib/remoteGuestDisk.js` binds the host-created disk to
the root-owned seed's workspace/owner identity, accepts only the image's known
directory layout for first initialization, and refuses an existing foreign
marker. Generic retained-disk mount validation still rejects unmarked nonempty
volumes. The bootstrap never replaces an established disk identity.

Home guests have no Firebase service-account credentials. The server selects
`remoteWorkspaceAuthority.js` instead of the Cloud Run Firestore authority.
It validates the lifecycle-issued boot/session/generation through the existing
credential broker every five minutes, caps local admission at five minutes plus
thirty seconds (and never beyond the broker response expiry),
and stops pi-web-ui on denial, transport failure or expiry. The remote-only
`remoteAuthorityLoss.js` handler then exits the runner with status 1, including
when agent shutdown fails or exceeds five seconds. Systemd's existing
`Restart=on-failure`/`RestartSec=5` policy retries the full bootstrap; every retry
must obtain current broker admission before starting pi-web-ui. Continued
revocation stays unavailable, while a transient outage can recover without a
manual VM restart. It issues no agent-task resume command and does not change boot identity.
The guest unit cleans up remaining processes before starting its replacement.
A released boot
cannot be readmitted by a late response. Broker requests have a ten-second
deadline. The host enforces the one-VM-per-workspace invariant; the broker fences
superseded boot identities. Lifecycle state remains control-plane-owned.
Guest activity helpers do not write Firestore, broker-filtered credentials do
not re-read account selection directly, and native model choices remain on the
retained disk. Cloud Run authority and telemetry are unchanged.

These fixes require an updated guest payload, bootstrap and systemd unit.
Quote the entire `RUNNER_CAPABILITIES` assignment in the unit so systemd retains
the JSON quotes, and use the retained home for user-installed executables.
Existing guests need an explicitly stopped, backed-up offline update; never
overwrite a base image while any retained QCOW2 overlay still references it.
Updating only Cloud Functions cannot repair an already-created guest disk.
Standard Cloud Run services do not need a new revision for the remote-only
branches, and these guest changes do not require a Functions deployment.

Operation completion must read workspace/session/host reservation records before
any transaction writes. Stop/delete/cancellation release capacity inside that
same transaction. A confirmed stop also publishes the owned session's stopped
state, so the UI and credential broker cannot retain a running session after
the guest is off. This uses an explicit reconciliation transition when the
session still says running. Only the original queued event drives automatic
retries, with platform backoff for pending/offline work; error-state writes do
not recursively enqueue themselves, and permanent failures require an explicit
retry. The captured boot identity prevents an old stop completion
from changing a newer boot's session. Successful completion clears earlier
operation/workspace errors. Deploy `api`, `provisionQueuedSession` and
`reconcileRemoteVmOperation` together for these shared lifecycle changes.

The session provisioning worker and operation reconciler can observe the same
start concurrently. A queued/running operation whose lease is held by another
worker returns `remote_vm_provisioning_pending`. The provisioning trigger retries
without marking the session failed or releasing its reservations. A later
attempt adopts the completed operation and publishes the running session;
it does not create or restart a second guest. Actual host failures retain their
existing error handling. Deploy both `provisionQueuedSession` and
`reconcileRemoteVmOperation`, plus `api`, when changing this shared lifecycle
code. No guest image or host helper update is required for this behavior.

The gateway hostname can also have a legacy Compute Engine route. The resolver
dispatches workspace-scoped tokens (the `wid` claim) to remote-libvirt before
looking up that hostname route, then verifies the token against the owned
remote session. An invalid remote token never falls back to Compute Engine.
Tokens without a workspace claim retain the legacy route contract. Deploy
`vmGatewayResolve_v2` for resolver dispatch changes; no gateway image rebuild
is needed.

The live canary is deliberately separate from the mocked/unit fixtures. The
operator must reserve one disposable host and one owner account, record the
release commit and guest-image/helper versions, and keep host addresses,
fingerprints and credentials out of committed evidence. Run the following
read-only host check from the prepared host before registering it:

```bash
python3 scripts/remote-vm-host/install.py --check-only --json
```

The result must contain `ready: true`, `kvmAvailable: true`,
`libvirtAvailable: true`, `networkReady: true`, and all required commands. A
`ready: false` result is a blocked rollout, not a reason to bypass the gate.
Install or update the host only with the matching release scripts and then
repeat the check. Do not delete or redefine an unrelated libvirt network or
guest while repairing readiness.

Run the checked-in browser cases with Chrome DevTools against the deployed
revision:

- `remote-vm.security-boundary` must reject a forged host ID with no workspace,
  guest, disk or tunnel side effect.
- `remote-vm.rollout-canary` must be run with an operator-supplied ready
  `remoteHostId`. It creates one disposable blank workspace/session, verifies
  the pi-web-ui/native terminal, writes a sentinel file and harmless user-scoped
  tool, disconnects/reconnects the browser, stops/starts the guest, exercises a
  duplicate mutation and a gateway/SSH interruption, then uses the explicit
  permanent-delete confirmation. Inventory the host's managed disk directory,
  libvirt domains and capacity after cleanup; unrelated guests and networks
  must be unchanged. Retain only sanitized screenshots, network status and
  operation IDs.

The current admission behavior is intentionally fail-closed: workspace
creation requires an owner-scoped host with `ready` status. If a canary cannot
be completed, leave admission disabled and record the blocker rather than
calling a mocked test a release. Existing remote workspaces must continue to
use their stored provider descriptor when admission is disabled.

Rollback is a Functions revision rollback, followed by disabling new remote
admission at the same configuration boundary. Do not remove the remote
provider dispatch, gateway, host key material or guest disks during rollback;
existing workspaces need those paths to stop, reconnect or finish deletion.


### Interactive terminal home spelling

pi-web-ui canonicalizes terminal working directories before spawning Bash.
The remote guest sources `scripts/remote-vm-guest/interactive-home.sh` from
`/etc/bash.bashrc`: if an interactive shell is already at the directory named
by `/home/mapache`, it runs `cd -L "$HOME"`. Selected project directories are
not changed. `pwd` shows the logical home while `pwd -P` still shows the durable
backing directory. No bind mount or upstream patch is needed; GCP is unchanged.

For an existing remote guest, install the file at
`/etc/mapache-vm/interactive-home.sh` and source it once from `/etc/bash.bashrc`.
This is a **guest-side** change, not a libvirt-host change. It takes effect in
new Bash terminals without a reboot. Do not overwrite any existing QCOW2 base
image to deploy this shell configuration. Reverting the v6 defaults does not
undo a v6 image or mount already installed on a host or guest; inventory those
before any runtime rollback and keep backing images referenced by existing disks.


### Five-minute remote authorization renewal (#743)

`session-runner/lib/remoteWorkspaceAuthority.js` renews guest admission every
300 seconds. Its 330-second local deadline leaves room for the existing
10-second broker request deadline. Both credential signers/verifiers use a
six-minute token lifetime; the broker still caps its response at token expiry.
A failed renewal still stops the agent immediately. This reduces check frequency;
it does not add retry-on-failure behavior.

`functions/vmGatewayResolve.service.js` issues remote SSH authority for at most
330 seconds, capped by the browser token expiry. `vm-gateway/proxy.js` renews
those live routes every 300 seconds, sooner for shorter remaining leases.
Every new HTTP/WebSocket request still requires authorization. Existing
Compute Engine routes keep their 10-second leases and five-second checks.
SSH transport keepalives remain at five seconds; they are not authorization
checks. Revocation of an already admitted remote guest/socket can now take
roughly five minutes to be observed, with a hard 330-second admission ceiling.
Explicit denial at a check still closes access immediately.

Rollout order matters: deploy the gateway accepting the longer leases first,
then `vmGatewayResolve_v2` and `remoteVmCredentials_v2`, then updated guest
payloads. The gateway remains compatible with an old resolver's short leases;
the broker accepts older five-minute guest tokens. Deploy the credential broker
before installing guests that issue six-minute tokens. Roll back guests before
rolling back the broker, and roll back the resolver before the gateway.

Existing retained VMs do not receive runtime files through a stop/start or a
host-helper update. Apply the two changed guest files
`session-runner/lib/remoteCredentials.service.js` and
`session-runner/lib/remoteWorkspaceAuthority.js` to their matching installed
payload under `/opt/mapache/payload/session-runner/lib/` during a stopped,
backed-up guest maintenance window, then start through Mapache. New images use
the updated source through the existing VM payload preparation workflow. Never
overwrite a base QCOW2 image referenced by retained disks. Standard Cloud Run
session runners do not need a new revision; the gateway does.


### v7 stable guest release (#746)

New remote VMs select the `mapache-remote-guest` release tag `v7`, containing
the five-minute authorization renewal from #743 and the current minimal
interactive Bash home-path rule. The host catalog keeps v4/v5/v6/v7 entries;
a v6 entry is compatibility metadata and is not selected unless an inventory
proves that the artifact exists. Functions records both the selected release
hint and the observed backing release, without treating a queued default as
proof of deployment.

Build with the immutable remote-runner payload workflow, recording the source
image digest, committed overlay hashes and final image checksum. Install a
new QCOW2 beside prior releases, verify its sidecar, then update the host
catalog's stable selector. Merging code or deploying Functions alone does not
install a guest image on the remote host. Existing guests retain their original
backing file; rollback changes only the selector for future overlays.

Deploy `api`, `provisionQueuedSession`, `reconcileRemoteVmOperation`,
`resizeQueuedSession`, `vmGatewayResolve_v2` and `remoteVmCredentials_v2` for the
shared provider/default and inspection changes. Standard Cloud Run session
runners need no new revision; the gateway renewal revision from #743 is already
compatible. Keep all image files referenced by existing overlays.

### Workspace image selection (#750)

The creation modal lists up to the three newest selectable releases present on
the ready host, with the stable release included when eligible. The host helper
reports this inventory from `/etc/mapache-vm/release-catalog.json`; each option
must have a matching QCOW2 file and build manifest. Reverted v6 remains
inspection/retention metadata and is not selectable for new guests. The UI
defaults to the installed stable release; if it is missing, the owner must
choose another available release.

The request carries only a release tag. Workspace admission resolves that tag
against the owner's last tested host inventory and persists the concrete image
name, release, Ubuntu image version, and SHA-256 in the runtime descriptor and
operation. The helper rechecks the image bytes against the build manifest and
requested digest before creating a QCOW2 overlay. It never substitutes the
host's current stable release. Retries, starts, and lost-response recovery keep
the persisted image identity. Existing descriptors without a digest retain
their legacy reader path, and existing overlays keep their original backing
file. For those descriptors, `guestImageVersion` identifies the retained
backing image while `guestImageRelease` remains a desired/default release hint;
the legacy current-default hint may differ from that version, while explicit
image selections and digest-pinned descriptors must match. Image identity is
shown read-only in workspace details; changing it on an existing disk is not
supported.

After staging an already-built compatible image beside the existing QCOW2
files, run the routine host updater to install the matching helper and release
catalog together. It does not download images or replace any QCOW2 file. Test
the host connection again to refresh its owner-scoped image inventory. If an
image disappears or its checksum changes after the UI loads, creation fails
without fallback. Rollback the catalog/helper together and keep every base file
referenced by a retained overlay.
