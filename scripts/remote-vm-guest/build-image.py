#!/usr/bin/env python3
"""Build and validate the versioned Ubuntu remote-libvirt guest image.

The builder deliberately has no network or credential behavior. Downloading
the Ubuntu artifact and producing the runner payload are separate, inspectable
steps. This command only accepts the checked-in base-image hash and a payload
that contains the pinned pi-web-ui/session-runner runtime contract.
"""

from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parent
MANIFEST_PATH = ROOT / "manifest.json"
IMAGE_VERSION_RE = re.compile(r"^[a-z0-9][a-z0-9._-]{0,63}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")
SECRET_NAME_RE = re.compile(
    r"(^|[-_.])(id_rsa|id_ed25519|authorized_keys)([-_.]|$)"
    r"|^\.env(?:\..*)?$"
    r"|(?:^|[-_.])(?:credentials?|service[-_]?account)(?:\.(?:json|yaml|yml|pem|key|txt))?$",
    re.IGNORECASE,
)
PRIVATE_KEY_RE = re.compile(
    r"-----BEGIN (?:OPENSSH |RSA |EC |DSA |ENCRYPTED )?PRIVATE KEY-----"
    r"\s+(?:(?:Proc-Type|DEK-Info):[^\n]+\n\s*)*[A-Za-z0-9+/=\s]{64,}"
)
SERVICE_ACCOUNT_RE = re.compile(r'"private_key"\s*:\s*"-----BEGIN', re.IGNORECASE)


class BuildError(RuntimeError):
    """A safe, user-facing image build validation failure."""


def load_manifest(path: Path = MANIFEST_PATH) -> dict:
    try:
        value = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as error:
        raise BuildError(f"unable to read guest manifest: {path}") from error
    validate_manifest(value)
    return value


def validate_manifest(manifest: dict) -> None:
    if not isinstance(manifest, dict) or manifest.get("schemaVersion") != 1:
        raise BuildError("guest manifest schemaVersion must be 1")
    release = manifest.get("release") or {}
    if release.get("imageName") != "mapache-remote-guest" or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", str(release.get("releaseTag", ""))):
        raise BuildError("guest release metadata is invalid")
    image_version = manifest.get("imageVersion")
    if image_version is not None and not IMAGE_VERSION_RE.fullmatch(str(image_version)):
        raise BuildError("guest imageVersion must be ubuntu-24.04-vN when supplied")
    distribution = manifest.get("distribution") or {}
    if distribution != {
        "id": "ubuntu",
        "version": "24.04",
        "codename": "noble",
        "architecture": "amd64",
    }:
        raise BuildError("guest distribution must be Ubuntu 24.04 noble amd64")

    base = manifest.get("base") or {}
    if not base.get("filename") or not str(base.get("url", "")).startswith("https://cloud-images.ubuntu.com/"):
        raise BuildError("guest base image must come from cloud-images.ubuntu.com")
    if not SHA256_RE.fullmatch(str(base.get("sha256", ""))):
        raise BuildError("guest base image must have a SHA-256 pin")
    if base.get("format") != "qcow2":
        raise BuildError("guest base image must be QCOW2")

    resources = manifest.get("resources") or {}
    expected_resources = {
        "vcpus": 2,
        "memoryMiB": 8192,
        "diskGiB": 40,
        "diskFormat": "qcow2",
        "thinProvisioned": True,
    }
    if resources != expected_resources:
        raise BuildError("guest resources must remain 2 vCPU, 8 GiB, 40 GiB thin QCOW2")

    runtime = manifest.get("runtime") or {}
    if runtime.get("source") != "session-runner/Dockerfile.remote-vm-runner" or runtime.get("sourceVariant") != "remote-vm-runner":
        raise BuildError("guest runtime must use the dedicated remote-vm-runner image source")
    if runtime.get("agentUiVersion") != "pi-web-ui-v1" or runtime.get("healthPath") != "/runner/health":
        raise BuildError("guest must use the managed pi-web-ui v1 and /runner/health")
    if runtime.get("listenHost") != "private-guest-interface" or runtime.get("upstreamHost") != "127.0.0.1":
        raise BuildError("guest runtime must separate its private listener from the upstream loopback service")
    if runtime.get("listenPort") != 8080 or runtime.get("upstreamPort") != 8787:
        raise BuildError("guest runtime ports do not match the runner contract")
    guest_agent = manifest.get("guestAgent") or {}
    if guest_agent != {
        "package": "qemu-guest-agent",
        "service": "qemu-guest-agent.service",
        "channel": "org.qemu.guest_agent.0",
        "marker": "/etc/mapache-vm/qemu-guest-agent.enabled",
    }:
        raise BuildError("guest must declare the standard QEMU guest-agent contract")
    capabilities = runtime.get("capabilities") or {}
    if capabilities.get("terminal") is not True or capabilities.get("chrome") is not True:
        raise BuildError("guest must retain the native terminal and support headed Chrome")

    network = manifest.get("network") or {}
    if network.get("cidr") != "192.168.250.0/24" or network.get("publicListener") is not False:
        raise BuildError("guest network must be the private managed libvirt network")
    try:
        network_cidr = ipaddress.ip_network(network["cidr"])
    except ValueError as error:
        raise BuildError("guest network CIDR is invalid") from error
    if not network_cidr.is_private:
        raise BuildError("guest network CIDR must be private")

    paths = manifest.get("durablePaths") or []
    if not paths or any(not path.startswith("/var/lib/mapache/workspace/") for path in paths):
        raise BuildError("all guest durable paths must remain below the retained disk")
    payload = manifest.get("payload") or {}
    if payload.get("credentialPolicy") != "no-baked-credentials":
        raise BuildError("guest payload must declare no-baked-credentials")
    if manifest.get("build", {}).get("upgradePolicy") != "new-workspaces-only-unless-explicit-migration":
        raise BuildError("guest upgrade policy must preserve existing disks")


def sha256_file(path: Path, chunk_size: int = 1024 * 1024) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(chunk_size), b""):
            digest.update(chunk)
    return digest.hexdigest()


def directory_digest(root: Path) -> str:
    digest = hashlib.sha256()
    for path in sorted(item for item in root.rglob("*") if item.is_file()):
        relative = path.relative_to(root).as_posix().encode()
        digest.update(len(relative).to_bytes(4, "big"))
        digest.update(relative)
        digest.update(sha256_file(path).encode())
    return digest.hexdigest()


def validate_payload(payload: Path, manifest: dict) -> dict:
    if not payload.is_dir():
        raise BuildError(f"payload directory does not exist: {payload}")
    required = [
        payload / "runtime/bin/node",
        payload / "session-runner/server.js",
        payload / "pi-web-ui/dist/server/index.js",
        payload / "pi-mcp-adapter/index.ts",
    ]
    missing = [str(path.relative_to(payload)) for path in required if not path.is_file()]
    if missing:
        raise BuildError(f"guest payload is missing: {', '.join(missing)}")
    node = payload / "runtime/bin/node"
    if not node.stat().st_mode & 0o111:
        raise BuildError("guest payload node runtime is not executable")

    payload_descriptor = payload / "payload.json"
    descriptor = None
    if payload_descriptor.exists():
        try:
            descriptor = json.loads(payload_descriptor.read_text())
        except (OSError, json.JSONDecodeError) as error:
            raise BuildError("guest payload.json is not valid JSON") from error
        if descriptor.get("schemaVersion") != manifest["payload"]["schemaVersion"]:
            raise BuildError("guest payload schema does not match the image manifest")
        if descriptor.get("runnerEntry") != "session-runner/server.js":
            raise BuildError("guest payload runner entry is not the session runner")
        source_image = descriptor.get("sourceImage")
        if source_image and not re.fullmatch(r".+@sha256:[0-9a-f]{64}", str(source_image)):
            raise BuildError("guest payload source image must be content-addressed")
        if descriptor.get("sourceVariant") != manifest["runtime"]["sourceVariant"]:
            raise BuildError("guest payload source variant does not match the image manifest")
        overlay = descriptor.get("guestOverlay")
        if overlay is not None:
            if not isinstance(overlay, dict) or overlay.get("schemaVersion") != 1:
                raise BuildError("guest payload overlay metadata is invalid")
            if not re.fullmatch(r"[0-9a-f]{40}", str(overlay.get("sourceCommit", ""))):
                raise BuildError("guest payload overlay source commit is invalid")
            files = overlay.get("files")
            if not isinstance(files, list) or not files:
                raise BuildError("guest payload overlay file list is invalid")
            for entry in files:
                if (not isinstance(entry, dict) or
                        not isinstance(entry.get("path"), str) or
                        not SHA256_RE.fullmatch(str(entry.get("sha256", "")))):
                    raise BuildError("guest payload overlay file metadata is invalid")
                overlay_path = (payload / entry["path"]).resolve()
                if payload.resolve() not in overlay_path.parents or not overlay_path.is_file():
                    raise BuildError("guest payload overlay file is missing")
                if sha256_file(overlay_path) != entry["sha256"]:
                    raise BuildError("guest payload overlay file hash does not match")
            build_files = overlay.get("buildFiles")
            if not isinstance(build_files, list) or not build_files:
                raise BuildError("guest payload build file metadata is invalid")
            repo_root = ROOT.parent.parent.resolve()
            for entry in build_files:
                if (not isinstance(entry, dict) or
                        not isinstance(entry.get("path"), str) or
                        not SHA256_RE.fullmatch(str(entry.get("sha256", "")))):
                    raise BuildError("guest payload build file metadata is invalid")
                build_path = (repo_root / entry["path"]).resolve()
                if repo_root not in build_path.parents or not build_path.is_file():
                    raise BuildError("guest payload build file is missing")
                if sha256_file(build_path) != entry["sha256"]:
                    raise BuildError("guest payload build file hash does not match")

    scanned_files = 0
    for path in payload.rglob("*"):
        if not path.is_file():
            continue
        scanned_files += 1
        if SECRET_NAME_RE.search(path.name):
            raise BuildError(f"guest payload contains a credential-looking file: {path.name}")
        try:
            with path.open("rb") as stream:
                sample = stream.read(2 * 1024 * 1024)
        except OSError as error:
            raise BuildError(f"unable to inspect guest payload file: {path}") from error
        decoded = sample.decode("utf-8", errors="ignore").replace("\\n", "\n").replace("\\r", "\r")
        if PRIVATE_KEY_RE.search(decoded) or SERVICE_ACCOUNT_RE.search(
            decoded
        ):
            raise BuildError(f"guest payload contains private-key material: {path.name}")
    if scanned_files == 0:
        raise BuildError("guest payload is empty")
    result = {"sha256": directory_digest(payload), "fileCount": scanned_files}
    if descriptor:
        if descriptor.get("sourceImage"):
            result["sourceImage"] = descriptor["sourceImage"]
        if descriptor.get("sourceVariant"):
            result["sourceVariant"] = descriptor["sourceVariant"]
        if descriptor.get("guestOverlay"):
            result["guestOverlay"] = descriptor["guestOverlay"]
    return result


def command_output(command: list[str], runner=subprocess.run) -> str:
    result = runner(command, check=True, text=True, capture_output=True)
    return result.stdout or ""


def qemu_info(path: Path, runner=subprocess.run) -> dict:
    raw = command_output(["qemu-img", "info", "--output=json", str(path)], runner)
    try:
        info = json.loads(raw)
    except json.JSONDecodeError as error:
        raise BuildError("qemu-img returned invalid JSON") from error
    if info.get("format") != "qcow2":
        raise BuildError("base image is not QCOW2")
    return info


def verify_base_image(path: Path, manifest: dict, runner=subprocess.run) -> dict:
    if not path.is_file():
        raise BuildError(f"base image does not exist: {path}")
    expected = manifest["base"]["sha256"]
    observed = sha256_file(path)
    if observed != expected:
        raise BuildError(f"base image SHA-256 mismatch: expected {expected}, got {observed}")
    info = qemu_info(path, runner)
    return {"sha256": observed, "format": info["format"], "virtualSize": info.get("virtual-size")}


def build_image(base_image: Path, payload: Path, output: Path, manifest: dict, runner=subprocess.run) -> dict:
    base = verify_base_image(base_image, manifest, runner)
    payload_info = validate_payload(payload, manifest)
    if output.resolve() == base_image.resolve():
        raise BuildError("output image must not overwrite the base image")
    if output.exists():
        raise BuildError(f"refusing to overwrite existing guest image: {output}")
    if any(shutil.which(tool) is None for tool in ("qemu-img", "virt-customize", "virt-resize")):
        raise BuildError("qemu-img, virt-customize and virt-resize are required to build a guest image")

    output.parent.mkdir(parents=True, exist_ok=True)
    staging = Path(tempfile.mkdtemp(prefix="mapache-guest-image-"))
    try:
        bootstrap = ROOT / "mapache-guest-bootstrap.sh"
        unit = ROOT / "mapache-guest.service"
        staged_payload = staging / "payload"
        shutil.copytree(payload, staged_payload, symlinks=True)
        # Copy to a new standalone QCOW2 first. A retained workspace disk must
        # not depend on the downloadable base image remaining on the host.
        runner(["qemu-img", "create", "-f", "qcow2", str(output), f"{manifest['resources']['diskGiB']}G"], check=True)
        # Root on the hash-pinned Noble image is /dev/sda1.
        runner(["virt-resize", "--format", "qcow2", "--output-format", "qcow2",
                "--expand", "/dev/sda1", str(base_image), str(output)], check=True)
        runner([
            "virt-customize", "-a", str(output),
            "--install", "ca-certificates,curl,git,openssh-client,python3,xvfb,x11vnc,x11-utils,openbox,fonts-liberation,qemu-guest-agent",
            "--mkdir", "/opt/mapache",
            "--mkdir", "/etc/mapache-vm",
            "--mkdir", "/usr/local/libexec",
            "--mkdir", "/var/lib/mapache/workspace",
            *[argument for path in manifest["durablePaths"] for argument in ("--mkdir", path)],
            "--copy-in", f"{staged_payload}:/opt/mapache",
            "--upload", f"{bootstrap}:/usr/local/libexec/mapache-guest-bootstrap",
            "--upload", f"{unit}:/etc/systemd/system/mapache-guest.service",
            "--run", str(ROOT / "install-chrome.sh"),
            "--upload", f"{ROOT / 'interactive-home.sh'}:/etc/mapache-vm/interactive-home.sh",
            "--append-line", "/etc/bash.bashrc:. /etc/mapache-vm/interactive-home.sh",
            "--run-command", "useradd --system --no-create-home --home-dir /home/mapache --shell /usr/sbin/nologin mapache || true",
            "--run-command", "systemctl enable qemu-guest-agent.service",
            "--run-command", "install -d -m 0755 /etc/mapache-vm && printf 'enabled\\n' > /etc/mapache-vm/qemu-guest-agent.enabled",
            "--run-command", "chown -R mapache:mapache /var/lib/mapache",
            "--run-command", "ln -sT /var/lib/mapache/workspace/home /home/mapache",
            "--run-command", "chmod 0755 /usr/local/libexec/mapache-guest-bootstrap",
            "--run-command", "ln -sfn /opt/mapache/payload/session-runner /app",
            "--run-command", "ln -s /var/lib/mapache/workspace/workspace /workspace",
            "--run-command", "ln -sfn /opt/mapache/payload/runtime/lib-node-modules /usr/local/lib/node_modules",
            "--run-command", "ln -sfn /opt/mapache/payload/runtime/pi /usr/local/bin/pi",
            "--run-command", "mkdir -p /etc/systemd/system/multi-user.target.wants",
            "--run-command", "ln -sfn /etc/systemd/system/mapache-guest.service /etc/systemd/system/multi-user.target.wants/mapache-guest.service",
            # No Snap workload is part of v1. Its network seeding must not
            # block cloud-final and the private runtime configuration.
            "--run-command", "systemctl mask snapd.service snapd.socket snapd.seeded.service snapd.autoimport.service",
            # virt-resize renumbers the pinned image's GPT partitions. Rebuild
            # the BIOS core image and menu so GRUB does not use the old prefix.
            "--run-command", "grub-install --target=i386-pc /dev/sda && update-grub",
        ], check=True)
        image_info = qemu_info(output, runner)
        result = {
            "schemaVersion": 1,
            "imageName": manifest["release"]["imageName"],
            "releaseTag": manifest["release"]["releaseTag"],
            "imageVersion": manifest.get("imageVersion"),
            "baseImage": base,
            "payload": payload_info,
            "virtualSize": image_info.get("virtual-size"),
            "format": image_info.get("format"),
            "thinProvisioned": manifest["resources"]["thinProvisioned"],
        }
        result["imageSha256"] = sha256_file(output)
        output.with_name(f"{output.name}.manifest.json").write_text(json.dumps(result, indent=2) + "\n")
        return result
    except Exception:
        if output.exists():
            output.unlink()
        raise
    finally:
        shutil.rmtree(staging, ignore_errors=True)


def plan(base_image: Path | None, payload: Path | None, output: Path | None, manifest: dict) -> dict:
    result = {
        "imageName": manifest["release"]["imageName"],
        "releaseTag": manifest["release"]["releaseTag"],
        "imageVersion": manifest.get("imageVersion"),
        "base": manifest["base"],
        "resources": manifest["resources"],
        "runtime": manifest["runtime"],
        "network": manifest["network"],
        "durablePaths": manifest["durablePaths"],
        "output": str(output) if output else None,
    }
    if base_image and base_image.exists():
        result["baseObservedSha256"] = sha256_file(base_image)
    if payload and payload.exists():
        result["payload"] = validate_payload(payload, manifest)
    return result


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, default=MANIFEST_PATH)
    parser.add_argument("--base-image", type=Path)
    parser.add_argument("--payload", type=Path)
    parser.add_argument("--output", type=Path)
    parser.add_argument("--dry-run", action="store_true", help="validate and print the build plan without mutating an image")
    args = parser.parse_args(argv)
    try:
        manifest = load_manifest(args.manifest)
        if args.dry_run:
            print(json.dumps(plan(args.base_image, args.payload, args.output, manifest), indent=2, sort_keys=True))
            return 0
        if not args.base_image or not args.payload or not args.output:
            parser.error("--base-image, --payload and --output are required unless --dry-run is used")
        print(json.dumps(build_image(args.base_image, args.payload, args.output, manifest), indent=2, sort_keys=True))
        return 0
    except (BuildError, OSError, subprocess.CalledProcessError) as error:
        print(f"guest image build failed: {error}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
