#!/usr/bin/env python3
"""Tests for the explicit operator-only retained-guest migration."""

import importlib.util
from pathlib import Path
from types import SimpleNamespace
import tempfile
import unittest
from unittest.mock import patch
import xml.etree.ElementTree as ET


ROOT = Path(__file__).parent
spec = importlib.util.spec_from_file_location("migrate_guest_agent", ROOT / "migrate-guest-agent.py")
migration = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migration)
helper = migration.helper


class GuestAgentMigrationTests(unittest.TestCase):
    def test_migration_updates_only_the_stopped_managed_guest_and_is_idempotent(self):
        guest_id = "mapache-ws-agent-migrate"
        with tempfile.TemporaryDirectory() as directory:
            disk_dir = Path(directory)
            disk = disk_dir / f"{guest_id}.qcow2"
            disk.write_bytes(b"retained sentinel and overlay metadata")
            unrelated = disk_dir / "unrelated.qcow2"
            unrelated.write_bytes(b"untouched")
            backing = disk_dir / "ubuntu-24.04-v7.qcow2"
            backing.write_bytes(b"backing image must remain unchanged")
            domain = ET.fromstring(helper.guest_xml(guest_id).replace(
                '<channel type="unix"><source mode="bind"/><target type="virtio" name="org.qemu.guest_agent.0"/></channel>', ""))
            domain.find("./devices/disk[@device='disk']/source").set("file", str(disk))
            backing_store = ET.SubElement(domain.find("./devices/disk[@device='disk']"), "backingStore")
            ET.SubElement(backing_store, "source", {"file": str(backing)})
            current_xml = ET.tostring(domain, encoding="unicode")
            marker = False
            commands = []

            def runner(command, **kwargs):
                nonlocal current_xml, marker
                commands.append(command)
                if "domstate" in command:
                    return SimpleNamespace(returncode=0, stdout="shut off\n", stderr="")
                if "dumpxml" in command:
                    return SimpleNamespace(returncode=0, stdout=current_xml, stderr="")
                if command[0] == "virt-cat":
                    return SimpleNamespace(returncode=0 if marker else 1, stdout="enabled\n" if marker else "", stderr="")
                if command[0] == "virt-customize":
                    marker = True
                    return SimpleNamespace(returncode=0, stdout="", stderr="")
                if command[0] == "virsh" and "define" in command:
                    current_xml = Path(command[-1]).read_text()
                    return SimpleNamespace(returncode=0, stdout="", stderr="")
                raise AssertionError(command)

            with patch.object(helper, "DISK_DIR", disk_dir):
                first = migration.migrate_guest(guest_id, runner=runner)
                self.assertTrue(first["diskUpdated"])
                self.assertTrue(first["channelUpdated"])
                self.assertTrue(first["guestAgentChannel"])
                self.assertEqual(disk.read_bytes(), b"retained sentinel and overlay metadata")
                self.assertEqual(unrelated.read_bytes(), b"untouched")
                self.assertEqual(backing.read_bytes(), b"backing image must remain unchanged")
                self.assertIn(str(backing), current_xml)

                command_count = len(commands)
                second = migration.migrate_guest(guest_id, runner=runner)

            self.assertFalse(second["diskUpdated"])
            self.assertFalse(second["channelUpdated"])
            self.assertTrue(second["guestAgentChannel"])
            self.assertEqual(len(commands), command_count + 3)  # domstate, dumpxml, virt-cat
            self.assertEqual(sum(command[0] == "virt-customize" for command in commands), 1)
            self.assertEqual(sum("define" in command for command in commands), 1)

    def test_migration_refuses_a_running_guest(self):
        guest_id = "mapache-ws-agent-running"

        def runner(command, **kwargs):
            return SimpleNamespace(returncode=0, stdout="running\n", stderr="")

        with self.assertRaisesRegex(RuntimeError, "stop the managed guest"):
            migration.migrate_guest(guest_id, runner=runner)


if __name__ == "__main__":
    unittest.main()
