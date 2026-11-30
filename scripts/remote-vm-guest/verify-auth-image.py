#!/usr/bin/env python3
"""Boot a disposable image overlay and observe one real five-minute auth renewal.

Uses a synthetic credential broker inside the guest, never production credentials.
Requires local system-libvirt access. Does not change installed images or guests.
"""

import argparse
import json
from pathlib import Path
import subprocess
import tempfile
import time
import uuid
import xml.etree.ElementTree as ET
import sys

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "remote-vm-host"))
import helper

PROBE = r"""
const assert = require('node:assert/strict');
const http = require('node:http');
const {createRemoteCredentialsService} = require('/app/lib/remoteCredentials.service');
const {createRemoteWorkspaceAuthority} = require('/app/lib/remoteWorkspaceAuthority');
let calls = 0;
let lost = 0;
const server = http.createServer((req, res) => {
  const encoded = req.headers.authorization.slice(7).split('.')[0];
  const claims = JSON.parse(Buffer.from(encoded, 'base64url'));
  assert.equal(claims.exp - claims.iat, 360);
  calls++;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ok: true, generation: 1,
    expiresAt: new Date(claims.exp * 1000).toISOString(),
    auth: {providers: {}, entries: {}}, environment: {}, mcpConfig: {mcpServers: {}}}));
});
server.listen(0, '127.0.0.1', async () => {
  const config = {workspaceId: 'image-smoke', sessionId: 'smoke-session', ownerUid: 'smoke-owner',
    sessionBrowserTokenSecret: 'synthetic-image-test-only', agentRuntimeGeneration: 1,
    agentRuntimeBootInstanceId: 'smoke-boot',
    remoteCredentialBrokerUrl: `http://127.0.0.1:${server.address().port}`};
  const authority = createRemoteWorkspaceAuthority({config,
    remoteCredentials: createRemoteCredentialsService(config), onLost: () => { lost++; }});
  try {
    await authority.acquire();
    assert.equal(calls, 1);
    await new Promise(resolve => setTimeout(resolve, 20000));
    assert.equal(calls, 1, 'must not renew every five seconds');
    assert.equal(authority.isCurrentWriter(), true, 'must outlive the old 15-second lease');
    await new Promise(resolve => setTimeout(resolve, 285000));
    assert.equal(calls, 2, 'must renew once at five minutes');
    assert.equal(lost, 0);
    assert.equal(authority.isCurrentWriter(), true, 'renewed admission remains valid');
    console.log('AUTH_IMAGE_PASS brokerCalls=2 elapsedSeconds=305');
  } catch (error) {
    console.error('AUTH_IMAGE_FAIL', error.message);
    process.exitCode = 1;
  } finally {
    await authority.release();
    server.close();
  }
});
"""


def run(*args):
    return subprocess.check_output([str(arg) for arg in args], text=True)


def virsh(*args):
    return run("virsh", "-c", "qemu:///system", *args)


def verify(image, evidence):
    name = "mapache-auth-smoke-" + uuid.uuid4().hex[:12]
    with tempfile.TemporaryDirectory(prefix="mapache-auth-smoke-", dir="/var/tmp") as temp:
        directory = Path(temp)
        directory.chmod(0o711)
        helper.DISK_DIR = directory
        disk = directory / f"{name}.qcow2"
        run("qemu-img", "create", "-f", "qcow2", "-F", "qcow2", "-b", image, disk)
        config = {"write_files": [{"path": "/root/check-auth.cjs", "content": PROBE}],
                  "runcmd": [["systemctl", "stop", "mapache-guest.service"],
                             ["sh", "-c", "/opt/mapache/payload/runtime/bin/node /root/check-auth.cjs >/root/auth-result.log 2>&1; sync; shutdown -h now"]]}
        seed = directory / "user-data"
        seed.write_text("#cloud-config\n" + json.dumps(config))
        metadata = directory / "metadata"
        metadata.write_text(json.dumps({"instance-id": name, "local-hostname": name}))
        run("cloud-localds", directory / f"{name}.seed.iso", seed, metadata)
        serial = directory / "serial.log"
        serial.touch(mode=0o622)
        serial.chmod(0o622)
        domain = ET.fromstring(helper.guest_xml(name))
        domain.find("memory").text = "2048"
        domain.find("currentMemory").text = "2048"
        devices = domain.find("devices")
        devices.remove(devices.find("console"))
        port = ET.SubElement(devices, "serial", type="file")
        ET.SubElement(port, "source", path=str(serial), append="on")
        ET.SubElement(port, "target", port="0")
        xml = directory / "domain.xml"
        ET.ElementTree(domain).write(xml)
        defined = False
        try:
            virsh("define", xml)
            defined = True
            virsh("start", name)
            print(f"Started disposable guest {name}; observing a real five-minute renewal", flush=True)
            deadline = time.monotonic() + 480
            while time.monotonic() < deadline:
                if virsh("domstate", name).strip() == "shut off":
                    break
                time.sleep(5)
            else:
                raise RuntimeError("auth image smoke timed out")
            result = run("virt-cat", "-a", disk, "/root/auth-result.log")
            evidence.with_suffix(".result.txt").write_text(result)
            if "AUTH_IMAGE_PASS brokerCalls=2" not in result or "AUTH_IMAGE_FAIL" in result:
                raise RuntimeError("guest auth probe failed; inspect local result evidence")
            print("PASS: installed guest runtime renewed once at five minutes and retained admission", flush=True)
        finally:
            if serial.exists():
                evidence.write_text(serial.read_text(errors="replace"))
            if defined:
                if virsh("domstate", name).strip() != "shut off":
                    virsh("destroy", name)
                virsh("undefine", name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--image", type=Path, required=True)
    parser.add_argument("--evidence", type=Path, required=True)
    args = parser.parse_args()
    verify(args.image.resolve(strict=True), args.evidence.resolve())
