#!/usr/bin/env python3
"""Forced-command boundary for the Mapache libvirt management account."""

import hashlib
import json
import hashlib
import os
from pathlib import Path
import re
import signal
import shutil
import subprocess
import sys
import tempfile
import time
import xml.etree.ElementTree as ET
from mapache_guest_config import MAX_CONFIG_BYTES, configuration_id, write_seed

VERSION = "1"
APP_PREFIX = "mapache-ws-"
NETWORK = "mapache-vm"
GUEST_NETWORK_CIDR = "192.168.250.0/24"
STORAGE_DIR = Path("/var/lib/mapache-vm")
IMAGE_DIR = STORAGE_DIR / "images"
DISK_DIR = STORAGE_DIR / "disks"
RELEASE_CATALOG_PATH = Path("/etc/mapache-vm/release-catalog.json")
SOURCE_RELEASE_CATALOG_PATH = Path(__file__).with_name("release-catalog.json")
# Compatibility exports for callers that used the old constants. The active
# release and all retained legacy paths come from release-catalog.json below.
def _source_release_catalog():
    try:
        return json.loads(SOURCE_RELEASE_CATALOG_PATH.read_text())
    except (OSError, json.JSONDecodeError):
        return {"releases": {}}


_SOURCE_RELEASES = _source_release_catalog().get("releases", {})
IMAGE_VERSION = next((entry.get("imageVersion") for entry in _SOURCE_RELEASES.values()
                      if entry.get("releaseTag") == _source_release_catalog().get("stableRelease")), None)
LEGACY_IMAGE_VERSIONS = tuple(entry.get("imageVersion") for tag, entry in _SOURCE_RELEASES.items()
                              if tag != _source_release_catalog().get("stableRelease") and entry.get("imageVersion"))
IMAGE_PATH = IMAGE_DIR / f"{IMAGE_VERSION}.qcow2" if IMAGE_VERSION else None
IMAGE_PATHS = {version: IMAGE_DIR / f"{version}.qcow2" for version in (IMAGE_VERSION, *LEGACY_IMAGE_VERSIONS) if version}
DISK_SIZE = "40G"
VCPUS = 2
MEMORY_MIB = 8192
ALLOWED_ACTIONS = {"status", "capacity", "inspect", "create", "configure", "resize", "start", "stop", "destroy", "forward"}
ID_PATTERN = re.compile(r"^mapache-ws-[a-z0-9][a-z0-9-]{0,62}$")
RELEASE_TAG_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
IMAGE_VERSION_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


def load_release_catalog():
    path = RELEASE_CATALOG_PATH if RELEASE_CATALOG_PATH.is_file() else SOURCE_RELEASE_CATALOG_PATH
    try:
        catalog = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as error:
        raise ValueError("managed guest release catalog is invalid") from error
    if catalog.get("schemaVersion") != 1 or not RELEASE_TAG_RE.fullmatch(str(catalog.get("stableRelease", ""))):
        raise ValueError("managed guest release catalog is invalid")
    releases = catalog.get("releases")
    if not isinstance(releases, dict) or not releases:
        raise ValueError("managed guest release catalog has no releases")
    for tag, release in releases.items():
        if not RELEASE_TAG_RE.fullmatch(str(tag)) or not isinstance(release, dict):
            raise ValueError("managed guest release tag is invalid")
        if release.get("releaseTag") != tag or not IMAGE_VERSION_RE.fullmatch(str(release.get("imageVersion", ""))):
            raise ValueError("managed guest release metadata is invalid")
        filename = str(release.get("fileName", ""))
        if not filename.endswith(".qcow2") or Path(filename).name != filename:
            raise ValueError("managed guest release filename is invalid")
        checksum = release.get("diskSha256")
        if checksum is not None and not SHA256_RE.fullmatch(str(checksum)):
            raise ValueError("managed guest release checksum is invalid")
    if catalog["stableRelease"] not in releases:
        raise ValueError("managed guest stable release is missing")
    return catalog


def release_for_tag(tag):
    catalog = load_release_catalog()
    release = catalog["releases"].get(str(tag))
    if not release:
        raise ValueError(f"managed guest release is not available: {tag}")
    return release


def selected_release():
    catalog = load_release_catalog()
    return catalog["stableRelease"], catalog["releases"][catalog["stableRelease"]]


def image_path_for_release(release):
    return IMAGE_DIR / release["fileName"]


def release_is_compatible(release):
    capabilities = release.get("capabilities") if isinstance(release.get("capabilities"), dict) else {}
    return release.get("selectableForNewWorkspaces") is True and all(
        capabilities.get(name) is True for name in ("terminal", "chrome", "npm"))


def release_manifest(release):
    image_path = image_path_for_release(release)
    manifest_path = image_path.with_name(f"{image_path.name}.manifest.json")
    if image_path.is_symlink() or not image_path.is_file() or manifest_path.is_symlink() or not manifest_path.is_file():
        return None
    try:
        manifest = json.loads(manifest_path.read_text())
    except (OSError, json.JSONDecodeError):
        return None
    image_sha = str(manifest.get("imageSha256", ""))
    if (manifest.get("releaseTag") != release.get("releaseTag") or
            manifest.get("imageVersion") != release.get("imageVersion") or
            not SHA256_RE.fullmatch(image_sha)):
        return None
    return manifest


def sha256_file(path):
    digest = hashlib.sha256()
    with Path(path).open("rb") as image:
        for chunk in iter(lambda: image.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def release_available(release, *, verify_image=False):
    manifest = release_manifest(release)
    if not manifest:
        return None
    image_path = image_path_for_release(release)
    expected = manifest["imageSha256"]
    if verify_image:
        try:
            if sha256_file(image_path) != expected:
                return None
        except OSError:
            return None
    return {**release, "imageSha256": expected}


def guest_image_inventory():
    catalog = load_release_catalog()
    releases = catalog["releases"]
    selectable = [(tag, release) for tag, release in releases.items() if release_is_compatible(release)]
    selectable.sort(key=lambda item: (int(item[1].get("selectionOrder", 0)), item[0]), reverse=True)
    selected = selectable[:3]
    stable = catalog["stableRelease"]
    if stable in releases and release_is_compatible(releases[stable]) and all(tag != stable for tag, _ in selected):
        selected = selected[:2] + [(stable, releases[stable])] if len(selected) >= 3 else selected + [(stable, releases[stable])]
    entries = []
    for tag, release in selected:
        available = release_available(release)
        capabilities = release.get("capabilities") if isinstance(release.get("capabilities"), dict) else {}
        entries.append({
            "releaseTag": tag,
            "imageVersion": release["imageVersion"],
            "label": str(release.get("label", release["imageVersion"]))[:96],
            "selectionOrder": int(release.get("selectionOrder", 0)),
            "selectable": True,
            "available": available is not None,
            "imageSha256": available["imageSha256"] if available else None,
            "capabilities": {key: capabilities.get(key) is True for key in ("terminal", "chrome", "npm")},
        })
    return {"imageName": catalog.get("imageName"), "stableRelease": stable, "releases": entries}


def release_for_path(path):
    path = Path(path)
    try:
        catalog = load_release_catalog()
    except ValueError:
        catalog = {"releases": {}}
    for release in catalog.get("releases", {}).values():
        if image_path_for_release(release) == path:
            return release
    return None


def selected_image_ready():
    return any(entry["available"] for entry in guest_image_inventory()["releases"])


def valid_guest_id(value):
    return bool(ID_PATTERN.fullmatch(str(value or "")))


def valid_forward_target(value):
    value = str(value or "")
    if ":" not in value:
        return False
    host, port = value.rsplit(":", 1)
    if not re.fullmatch(r"192\.168\.250\.(?:[2-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-4])", host):
        return False
    try:
        return 1 <= int(port) <= 65535
    except ValueError:
        return False


def virsh(*args, runner=subprocess.run):
    return runner(["virsh", "-c", "qemu:///system", *args], check=True, text=True, capture_output=True)


def virsh_optional(*args, runner=subprocess.run):
    return runner(["virsh", "-c", "qemu:///system", *args], check=False, text=True, capture_output=True)


def parse_state(output):
    match = re.search(r"^State:\s+(.+)$", output or "", re.MULTILINE)
    state = match.group(1).strip().lower() if match else "unknown"
    if state in {"running", "blocked", "paused"}:
        return "running"
    if state in {"shut off", "shutdown", "in shutdown", "crashed", "pmsuspended"}:
        return "stopped"
    return "unknown"


def image_version_for_path(path):
    release = release_for_path(path)
    return release.get("imageVersion") if release else None


def image_identity_for_path(path):
    release = release_for_path(path)
    if not release:
        return {"guestImageName": None, "guestImageRelease": None,
                "guestImageVersion": None, "guestImageSha256": None}
    manifest = release_manifest(release)
    return {"guestImageName": "mapache-remote-guest", "guestImageRelease": release["releaseTag"],
            "guestImageVersion": release["imageVersion"],
            "guestImageSha256": manifest["imageSha256"] if manifest else None}


def disk_backing_image(guest_id, *, runner=subprocess.run):
    disk = DISK_DIR / f"{guest_id}.qcow2"
    if not disk.is_file():
        return None
    result = runner(["qemu-img", "info", "--output=json", str(disk)], check=False, text=True, capture_output=True)
    if getattr(result, "returncode", 1) != 0:
        return None
    try:
        info = json.loads(result.stdout)
    except (ValueError, TypeError):
        return None
    backing = info.get("full-backing-filename") or info.get("backing-filename")
    if not backing:
        return None
    path = Path(backing)
    if not path.is_absolute():
        path = disk.parent / path
    return path


def inspect_guest(guest_id, *, runner=subprocess.run):
    info = virsh_optional("dominfo", guest_id, runner=runner)
    if getattr(info, "returncode", 1) != 0:
        backing_path = disk_backing_image(guest_id, runner=runner)
        image = image_identity_for_path(backing_path) if backing_path else None
        return {"version": VERSION, "network": NETWORK, "guestName": guest_id,
                "diskName": f"{guest_id}.qcow2", "exists": False, "state": "stopped", "supportsResize": True,
                "guestIp": None, "autostart": False, **(image or {})}
    # The image has no QEMU guest agent; the managed NAT network provides
    # DHCP leases that libvirt can inspect without guest-installed software.
    addresses = virsh_optional("domifaddr", guest_id, "--source", "lease", runner=runner)
    ip_match = re.search(r"\b(192\.168\.250\.(?:[2-9]|[1-9][0-9]|1[0-9]{2}|2[0-4][0-9]|25[0-4]))/", getattr(addresses, "stdout", "") or "")
    autostart = re.search(r"^Autostart:\s+enable", getattr(info, "stdout", "") or "", re.MULTILINE) is not None
    marker = DISK_DIR / f"{guest_id}.config-id"
    config_id = marker.read_text().strip() if marker.is_file() and (DISK_DIR / f"{guest_id}.seed.iso").is_file() else None
    state = parse_state(getattr(info, "stdout", ""))
    # The domain definition identifies the backing release while running and
    # stopped. A disk left by a lost create response is inspected separately.
    xml = virsh_optional("dumpxml", guest_id, *( ["--inactive"] if state == "stopped" else []), runner=runner)
    image = None
    if xml.returncode == 0:
        domain = ET.fromstring(xml.stdout)
        for disk_element in domain.findall("./devices/disk"):
            source = disk_element.find("source")
            backing = disk_element.find("backingStore/source")
            if source is not None and source.get("file") == str(DISK_DIR / f"{guest_id}.qcow2") and backing is not None:
                image = image_identity_for_path(backing.get("file"))
                break
    if image is None:
        backing_path = disk_backing_image(guest_id, runner=runner)
        image = image_identity_for_path(backing_path) if backing_path else None
    cpu = re.search(r"^CPU\(s\):\s+(\d+)", info.stdout, re.MULTILINE)
    memory = re.search(r"^Max memory:\s+(\d+) KiB", info.stdout, re.MULTILINE)
    return {"version": VERSION, "network": NETWORK, "guestName": guest_id,
            "supportsResize": True, "vcpus": int(cpu[1]) if cpu else None,
            "memoryMiB": int(memory[1]) // 1024 if memory else None,
            **(image or {}),
            "diskName": f"{guest_id}.qcow2", "exists": True, "supportsWorkspaceHostname": True,
            "state": state,
            "guestIp": ip_match.group(1) if ip_match else None, "autostart": autostart,
            "configurationId": config_id}


def guest_xml(guest_id):
    # All values are generated after valid_guest_id; no caller-supplied path,
    # bridge, disk, or network XML reaches libvirt.
    disk = DISK_DIR / f"{guest_id}.qcow2"
    return f'''<domain type="kvm">
  <name>{guest_id}</name>
  <memory unit="MiB">{MEMORY_MIB}</memory>
  <currentMemory unit="MiB">{MEMORY_MIB}</currentMemory>
  <vcpu placement="static">{VCPUS}</vcpu>
  <os><type arch="x86_64">hvm</type><boot dev="hd"/></os>
  <features><acpi/><apic/></features>
  <cpu mode="host-passthrough"/>
  <devices>
    <disk type="file" device="disk"><driver name="qemu" type="qcow2"/><source file="{disk}"/><target dev="vda" bus="virtio"/></disk>
    <disk type="file" device="cdrom"><driver name="qemu" type="raw"/><source file="{DISK_DIR / (guest_id + '.seed.iso')}"/><target dev="sda" bus="sata"/><readonly/></disk>
    <interface type="network"><source network="{NETWORK}"/><model type="virtio"/></interface>
    <console type="pty"><target type="serial" port="0"/></console>
  </devices>
</domain>\n'''


def create_guest(guest_id, selection=None, *, runner=subprocess.run):
    existing = inspect_guest(guest_id, runner=runner)
    disk = DISK_DIR / f"{guest_id}.qcow2"
    if selection is None:
        tag, release = selected_release()
        expected_sha = None
    else:
        if (not isinstance(selection, dict) or set(selection) != {"imageRelease", "imageSha256"} or
                not RELEASE_TAG_RE.fullmatch(str(selection.get("imageRelease", ""))) or
                not SHA256_RE.fullmatch(str(selection.get("imageSha256", "")))):
            raise ValueError("guest image selection is invalid")
        tag = selection["imageRelease"]
        release = release_for_tag(tag)
        if not release_is_compatible(release):
            raise ValueError("guest image release is not selectable")
        expected_sha = selection["imageSha256"]
    available = release_available(release, verify_image=True)
    if not available or (expected_sha and available["imageSha256"] != expected_sha):
        raise ValueError("selected guest release is not installed or verified")
    expected_sha = expected_sha or available["imageSha256"]
    if not disk.exists():
        image_path = image_path_for_release(release)
        DISK_DIR.mkdir(mode=0o750, parents=True, exist_ok=True)
        runner(["qemu-img", "create", "-f", "qcow2", "-F", "qcow2", "-b", str(image_path), str(disk), DISK_SIZE], check=True, text=True, capture_output=True)
    elif existing.get("guestImageRelease") != tag or existing.get("guestImageSha256") != expected_sha:
        raise ValueError("existing managed guest disk uses a different image release")
    if not existing["exists"]:
        with tempfile.NamedTemporaryFile("w", prefix="mapache-vm-", suffix=".xml", delete=False) as xml_file:
            xml_file.write(guest_xml(guest_id))
            xml_path = xml_file.name
        try:
            runner(["virsh", "-c", "qemu:///system", "define", xml_path], check=True, text=True, capture_output=True)
        finally:
            Path(xml_path).unlink(missing_ok=True)
        # Guests are explicitly managed by Mapache; host reboot does not
        # override the persisted stopped/running intent.
        runner(["virsh", "-c", "qemu:///system", "autostart", guest_id, "--disable"], check=True, text=True, capture_output=True)
    return inspect_guest(guest_id, runner=runner)


def ensure_host_cpu_passthrough(guest_id, *, runner=subprocess.run):
    state = virsh("domstate", guest_id, runner=runner).stdout.strip()
    if state != "shut off":
        raise ValueError("stop the managed guest before applying host CPU passthrough")
    domain = ET.fromstring(virsh("dumpxml", guest_id, "--inactive", runner=runner).stdout)
    if domain.findtext("name") != guest_id:
        raise ValueError("unexpected domain identity")
    cpu = domain.find("cpu")
    if cpu is not None and cpu.get("mode") == "host-passthrough":
        return False
    if cpu is None:
        cpu = ET.SubElement(domain, "cpu")
    else:
        cpu.clear()
    cpu.set("mode", "host-passthrough")
    with tempfile.NamedTemporaryFile(suffix=".xml") as definition:
        definition.write(ET.tostring(domain))
        definition.flush()
        virsh("define", definition.name, runner=runner)
    return True


def resize_guest(guest_id, resources, *, runner=subprocess.run):
    cpu, memory = resources.get("vcpus"), resources.get("memoryMiB")
    if (type(cpu) is not int or not 1 <= cpu <= 64 or type(memory) is not int
            or not 1024 <= memory <= 262144 or memory % 1024):
        raise ValueError("invalid guest resources")
    state = virsh("domstate", guest_id, runner=runner).stdout.strip()
    if state != "shut off":
        raise ValueError("stop the managed guest before resizing")
    domain = ET.fromstring(virsh("dumpxml", guest_id, "--inactive", runner=runner).stdout)
    if domain.findtext("name") != guest_id:
        raise ValueError("unexpected domain identity")
    for tag in ("memory", "currentMemory"):
        node = domain.find(tag)
        node.set("unit", "MiB")
        node.text = str(memory)
    domain.find("vcpu").text = str(cpu)
    with tempfile.NamedTemporaryFile(suffix=".xml") as definition:
        definition.write(ET.tostring(domain))
        definition.flush()
        virsh("define", definition.name, runner=runner)
    return inspect_guest(guest_id, runner=runner)


def mutate_guest(action, guest_id, selection=None, *, runner=subprocess.run):
    observed = inspect_guest(guest_id, runner=runner)
    if action == "start":
        if not observed["exists"]:
            observed = create_guest(guest_id, selection=selection, runner=runner)
        if observed["state"] != "running":
            ensure_host_cpu_passthrough(guest_id, runner=runner)
            if not (DISK_DIR / f"{guest_id}.seed.iso").is_file():
                raise ValueError("managed guest configuration is missing")
            runner(["virsh", "-c", "qemu:///system", "start", guest_id], check=True, text=True, capture_output=True)
        for _ in range(30):
            observed = inspect_guest(guest_id, runner=runner)
            if observed.get("guestIp"):
                return observed
            time.sleep(1)
        raise ValueError("managed guest DHCP address is not ready")
    elif action == "stop":
        if not observed["exists"]:
            raise ValueError("managed guest does not exist")
        if observed["state"] == "running":
            runner(["virsh", "-c", "qemu:///system", "shutdown", guest_id], check=True, text=True, capture_output=True)
            for _ in range(30):
                observed = inspect_guest(guest_id, runner=runner)
                if observed["state"] == "stopped":
                    break
                time.sleep(1)
    elif action == "destroy":
        if observed["exists"]:
            if observed["state"] == "running":
                runner(["virsh", "-c", "qemu:///system", "destroy", guest_id], check=True, text=True, capture_output=True)
            runner(["virsh", "-c", "qemu:///system", "undefine", guest_id], check=True, text=True, capture_output=True)
        disk = DISK_DIR / f"{guest_id}.qcow2"
        if disk.exists():
            disk.unlink()
        for suffix in ("seed.iso", "config-id"):
            (DISK_DIR / f"{guest_id}.{suffix}").unlink(missing_ok=True)
        return inspect_guest(guest_id, runner=runner)
    return inspect_guest(guest_id, runner=runner)


def handle(arguments, *, runner=subprocess.run):
    if not arguments:
        raise ValueError("missing Mapache helper action")
    action = arguments[0]
    if action == "ssh":
        return handle_ssh(arguments[1:])
    if action not in ALLOWED_ACTIONS:
        raise ValueError("unsupported Mapache helper action")
    if action == "forward":
        if len(arguments) != 2 or not valid_forward_target(arguments[1]):
            raise ValueError("forward target must be an approved guest address")
        # The SSH daemon applies the same PermitOpen network boundary. The
        # helper only emits a target descriptor; it never runs a shell command.
        return {"version": VERSION, "network": NETWORK, "target": arguments[1]}
    if action == "capacity":
        if len(arguments) != 1:
            raise ValueError("capacity does not accept a guest id")
        storage = __import__("shutil").disk_usage(STORAGE_DIR if STORAGE_DIR.exists() else Path("/var/lib"))
        return {"version": VERSION, "network": NETWORK, "cpuCount": os.cpu_count() or 0,
                "memoryBytes": memory_bytes(), "freeDiskBytes": storage.free}
    if len(arguments) > 2 or (len(arguments) == 2 and not valid_guest_id(arguments[1])):
        raise ValueError("guest id is not a Mapache-managed workspace id")
    guest_id = arguments[1] if len(arguments) == 2 else ""
    if action not in {"status"} and not guest_id:
        raise ValueError(f"{action} requires a managed guest id")
    if action == "status":
        if guest_id:
            return inspect_guest(guest_id, runner=runner)
        result = virsh("list", "--all", runner=runner)
        network = virsh_optional("net-info", NETWORK, runner=runner)
        network_ready = network.returncode == 0 and bool(re.search(
            r"^Active:\s+yes\s*$", network.stdout or "", re.MULTILINE))
        inventory = guest_image_inventory()
        return {"version": VERSION, "network": NETWORK, "guestId": None,
                "ready": bool(network_ready and Path("/dev/kvm").exists() and selected_image_ready()
                              and shutil.which("cloud-localds")),
                "supportsImageSelection": True,
                "guestImages": inventory["releases"],
                "guestImageName": inventory["imageName"],
                "stableRelease": inventory["stableRelease"],
                "virsh": result.stdout[-12000:]}
    if action == "inspect":
        if not guest_id:
            raise ValueError("inspect requires a managed guest id")
        return inspect_guest(guest_id, runner=runner)
    if action in {"create", "start"}:
        raw = sys.stdin.buffer.read(4097)
        if len(raw) > 4096:
            raise ValueError("guest image selection too large")
        try:
            selection = json.loads(raw) if raw else None
        except (ValueError, UnicodeDecodeError):
            raise ValueError("guest image selection is invalid") from None
        return create_guest(guest_id, selection=selection, runner=runner) if action == "create" else mutate_guest(action, guest_id, selection, runner=runner)
    if action == "resize":
        raw = sys.stdin.buffer.read(257)
        if len(raw) > 256:
            raise ValueError("guest resources too large")
        resources = json.loads(raw)
        if not isinstance(resources, dict) or set(resources) != {"vcpus", "memoryMiB"}:
            raise ValueError("invalid guest resources")
        return resize_guest(guest_id, resources, runner=runner)
    if action == "configure":
        raw = sys.stdin.buffer.read(MAX_CONFIG_BYTES + 1)
        if len(raw) > MAX_CONFIG_BYTES:
            raise ValueError("guest configuration is too large")
        try:
            config = json.loads(raw)
        except (ValueError, UnicodeDecodeError):
            raise ValueError("guest configuration is invalid") from None
        identity = configuration_id(config)
        observed = inspect_guest(guest_id, runner=runner)
        if not observed["exists"]:
            raise ValueError("managed guest does not exist")
        if observed.get("configurationId") == identity:
            return observed
        if observed["state"] != "stopped":
            raise ValueError("stop the managed guest before changing configuration")
        write_seed(guest_id, config, DISK_DIR, runner=runner)
        return inspect_guest(guest_id, runner=runner)
    return mutate_guest(action, guest_id, runner=runner)


def memory_bytes():
    try:
        for line in Path("/proc/meminfo").read_text().splitlines():
            if line.startswith("MemTotal:"):
                return int(line.split()[1]) * 1024
    except (OSError, ValueError):
        return 0
    return 0


def handle_ssh(original_arguments):
    if original_arguments:
        raise ValueError("ssh does not accept arguments")
    original = os.environ.get("SSH_ORIGINAL_COMMAND", "").strip()
    if original:
        parts = original.split()
        if parts[:1] != ["mapache-vm"] or parts[1:2] == ["ssh"]:
            raise ValueError("unsupported SSH command")
        return handle(parts[1:])
    # Empty command is the forwarding-only case. PermitOpen in sshd_config is
    # the authoritative destination restriction; never start an interactive shell.
    return {"version": VERSION, "forwarding": True, "network": NETWORK}


def main(argv=None):
    try:
        arguments = list(sys.argv[1:] if argv is None else argv)
        # sshd invokes the account's login shell with -c and ForceCommand.
        # This executable is that shell: never evaluate arbitrary shell text.
        if arguments[:1] == ["-c"]:
            if arguments != ["-c", "/usr/local/libexec/mapache-vm-helper ssh"]:
                raise ValueError("unsupported SSH shell command")
            arguments = ["ssh"]
        result = handle(arguments)
        print(json.dumps(result, sort_keys=True))
        if arguments == ["ssh"] and not os.environ.get("SSH_ORIGINAL_COMMAND") and os.environ.get("SSH_CONNECTION"):
            # Keep an -N forwarding session alive until the SSH client closes
            # it. No shell or command execution is attached to this process.
            while True:
                signal.pause()
        return 0
    except ValueError as error:
        print(json.dumps({"error": str(error), "version": VERSION}), file=sys.stderr)
        return 64


if __name__ == "__main__":
    raise SystemExit(main())
