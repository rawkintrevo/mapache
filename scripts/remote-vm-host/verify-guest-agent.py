#!/usr/bin/env python3
"""Verify the fixed, host-local QEMU guest-agent inspection contract.

Only guest-ping and guest-get-osinfo are issued. This command intentionally
has no guest-exec, guest-file, or caller-supplied QEMU Guest Agent operation.
"""

from __future__ import annotations

import argparse
import json
import subprocess
import time

import helper


def run(command, *, runner=subprocess.run):
    try:
        return runner(command, check=True, text=True, capture_output=True)
    except FileNotFoundError as error:
        raise RuntimeError(f"required host command is unavailable: {command[0]}") from error


def agent_call(guest_id, execute, *, runner=subprocess.run):
    if execute not in {"guest-ping", "guest-get-osinfo"}:
        raise ValueError("unsupported QEMU guest-agent inspection")
    request = json.dumps({"execute": execute}, separators=(",", ":"))
    result = run(["virsh", "-c", "qemu:///system", "qemu-agent-command", guest_id, request], runner=runner)
    try:
        response = json.loads(result.stdout)
    except json.JSONDecodeError as error:
        raise RuntimeError("QEMU guest-agent returned invalid JSON") from error
    if "error" in response:
        raise RuntimeError(f"QEMU guest-agent {execute} failed")
    return response


def wait_for_state(guest_id, expected, *, runner=subprocess.run):
    for _ in range(60):
        state = run(["virsh", "-c", "qemu:///system", "domstate", guest_id], runner=runner).stdout.strip().lower()
        if state == expected:
            return
        time.sleep(1)
    raise RuntimeError(f"guest did not reach {expected} state")


def wait_for_agent(guest_id, *, runner=subprocess.run):
    for _ in range(60):
        try:
            agent_call(guest_id, "guest-ping", runner=runner)
            return
        except RuntimeError:
            time.sleep(1)
    raise RuntimeError("QEMU guest-agent did not become ready")


def verify_guest(guest_id, *, restart=False, runner=subprocess.run):
    if not helper.valid_guest_id(guest_id):
        raise ValueError("guest id is not a Mapache-managed workspace id")
    observed = helper.inspect_guest(guest_id, runner=runner)
    if not observed["exists"]:
        raise RuntimeError("managed guest does not exist")
    if not observed.get("guestAgentChannel"):
        raise RuntimeError("managed guest has no org.qemu.guest_agent.0 channel; migrate it first")
    if observed["state"] != "running":
        raise RuntimeError("start the managed guest before guest-agent verification")

    wait_for_agent(guest_id, runner=runner)
    agent_call(guest_id, "guest-get-osinfo", runner=runner)
    result = {"guestId": guest_id, "initial": "passed", "readOperation": "guest-get-osinfo"}
    if restart:
        run(["virsh", "-c", "qemu:///system", "shutdown", guest_id], runner=runner)
        wait_for_state(guest_id, "shut off", runner=runner)
        run(["virsh", "-c", "qemu:///system", "start", guest_id], runner=runner)
        wait_for_state(guest_id, "running", runner=runner)
        wait_for_agent(guest_id, runner=runner)
        result["afterStopStart"] = "passed"
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("guest_id", help="one running mapache-ws-* guest")
    parser.add_argument("--after-stop-start", action="store_true",
                        help="stop and start the guest, then repeat guest-ping")
    args = parser.parse_args()
    try:
        result = verify_guest(args.guest_id, restart=args.after_stop_start)
    except (RuntimeError, ValueError) as error:
        raise SystemExit(str(error)) from error
    print(json.dumps(result, sort_keys=True))


if __name__ == "__main__":
    main()
