#!/usr/bin/env python3
"""Migrate one retained Mapache guest to the local QEMU guest-agent contract.

This is an operator-only maintenance command. It never stops a guest, changes
its backing image, or exposes guest-agent commands through the restricted SSH
helper. The guest must be stopped before its retained overlay is edited.
"""

from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import xml.etree.ElementTree as ET

import helper


AGENT_MARKER = Path(helper.GUEST_AGENT_MARKER)


def run(command, *, check=True, runner=subprocess.run):
    try:
        result = runner(command, check=check, text=True, capture_output=True)
    except FileNotFoundError as error:
        raise RuntimeError(f"required host command is unavailable: {command[0]}") from error
    if check and getattr(result, "returncode", 0) != 0:
        detail = (getattr(result, "stderr", "") or "").strip()
        raise RuntimeError(f"command failed: {command[0]}{(': ' + detail) if detail else ''}")
    return result


def domain_xml(guest_id, *, runner=subprocess.run):
    state = run(["virsh", "-c", "qemu:///system", "domstate", guest_id], runner=runner).stdout.strip().lower()
    if state != "shut off":
        raise RuntimeError(f"stop the managed guest before guest-agent migration (state: {state or 'unknown'})")
    result = run(["virsh", "-c", "qemu:///system", "dumpxml", guest_id, "--inactive"], runner=runner)
    try:
        domain = ET.fromstring(result.stdout)
    except ET.ParseError as error:
        raise RuntimeError("managed guest domain XML is invalid") from error
    if domain.findtext("name") != guest_id:
        raise RuntimeError("unexpected domain identity")
    return domain


def retained_disk(guest_id, domain):
    expected = helper.DISK_DIR / f"{guest_id}.qcow2"
    if expected.is_symlink() or not expected.is_file():
        raise RuntimeError(f"retained guest disk is missing or is a symlink: {expected}")
    sources = []
    for disk in domain.findall("./devices/disk"):
        if disk.get("device") == "disk":
            source = disk.find("source")
            if source is not None and source.get("file"):
                sources.append(Path(source.get("file")))
    if sources != [expected]:
        raise RuntimeError("managed guest disk does not match its expected retained overlay")
    return expected


def marker_present(disk, *, runner=subprocess.run):
    result = run(["virt-cat", "-a", str(disk), str(AGENT_MARKER)], check=False, runner=runner)
    return getattr(result, "returncode", 1) == 0 and getattr(result, "stdout", "").strip() == "enabled"


def install_guest_agent(disk, *, runner=subprocess.run):
    run([
        "virt-customize", "-a", str(disk),
        "--install", helper.GUEST_AGENT_PACKAGE,
        "--run-command", f"systemctl enable {helper.GUEST_AGENT_SERVICE}",
        "--run-command",
        f"install -d -m 0755 {AGENT_MARKER.parent} && printf 'enabled\\n' > {AGENT_MARKER}",
    ], runner=runner)


def define_channel(guest_id, domain, *, runner=subprocess.run):
    helper.ensure_guest_agent_channel(domain)
    with tempfile.NamedTemporaryFile("wb", suffix=".xml") as definition:
        definition.write(ET.tostring(domain, encoding="utf-8"))
        definition.flush()
        run(["virsh", "-c", "qemu:///system", "define", definition.name], runner=runner)


def migrate_guest(guest_id, *, dry_run=False, runner=subprocess.run):
    if not helper.valid_guest_id(guest_id):
        raise ValueError("guest id is not a Mapache-managed workspace id")
    domain = domain_xml(guest_id, runner=runner)
    disk = retained_disk(guest_id, domain)
    disk_needs_update = not marker_present(disk, runner=runner)
    channel_needs_update = not helper.has_guest_agent_channel(domain)
    if not dry_run:
        if disk_needs_update:
            install_guest_agent(disk, runner=runner)
        if channel_needs_update:
            define_channel(guest_id, domain, runner=runner)
    return {
        "guestId": guest_id,
        "disk": str(disk),
        "diskUpdated": disk_needs_update and not dry_run,
        "channelUpdated": channel_needs_update and not dry_run,
        "guestAgentChannel": helper.has_guest_agent_channel(domain),
        "wouldInstallPackage": disk_needs_update,
        "wouldAddChannel": channel_needs_update,
        "dryRun": dry_run,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("guest_id", help="one stopped mapache-ws-* guest")
    parser.add_argument("--dry-run", action="store_true", help="inspect without changing the disk or domain")
    args = parser.parse_args()
    if os.geteuid() != 0:
        raise SystemExit("guest-agent migration requires operator sudo")
    try:
        result = migrate_guest(args.guest_id, dry_run=args.dry_run)
    except (RuntimeError, ValueError) as error:
        raise SystemExit(str(error)) from error
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
