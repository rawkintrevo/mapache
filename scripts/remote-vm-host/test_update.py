#!/usr/bin/env python3
"""Exercise the host updater against disposable paths, not the running host."""

import json
import os
import stat
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import update


class UpdateTests(unittest.TestCase):
    def setUp(self):
        sandbox = tempfile.TemporaryDirectory()
        self.addCleanup(sandbox.cleanup)
        self.root = Path(sandbox.name)
        self.source_dir = self.root / "checkout"
        self.libexec_dir = self.root / "libexec"
        self.config_dir = self.root / "etc-mapache-vm"
        self.backup_dir = self.root / "backups"
        self.source_dir.mkdir()
        self.libexec_dir.mkdir()
        self.config_dir.mkdir()
        self.libexec_dir.chmod(0o755)
        self.config_dir.chmod(0o755)
        self.helper_source = self.source_dir / "helper.py"
        self.config_source = self.source_dir / "mapache_guest_config.py"
        self.helper = self.libexec_dir / "mapache-vm-helper"
        self.config = self.libexec_dir / "mapache_guest_config.py"
        self.catalog_source = self.source_dir / "release-catalog.json"
        self.catalog = self.config_dir / "release-catalog.json"
        self.helper_source.write_text("#!/usr/bin/env python3\n# Forced-command boundary\nVERSION = 2\n")
        self.config_source.write_text("# Managed guest configuration\nCONFIG_VERSION = 2\n")
        self.helper.write_text("#!/usr/bin/env python3\n# Forced-command boundary\nVERSION = 1\n")
        self.config.write_text("# Managed guest configuration\nCONFIG_VERSION = 1\n")
        self.catalog_source.write_text('{"imageName": "mapache-remote-guest", "stableRelease": "v2"}\n')
        self.catalog.write_text('{"imageName": "mapache-remote-guest", "stableRelease": "v1"}\n')
        self.helper.chmod(0o750)
        self.config.chmod(0o640)
        self.catalog.chmod(0o644)
        self.readiness = Mock(return_value={"ready": True})

    def run_update(self, **options):
        kwargs = dict(source_dir=self.source_dir, libexec_dir=self.libexec_dir,
                      config_dir=self.config_dir, backup_dir=self.backup_dir, readiness=self.readiness, **options)
        if os.geteuid() == 0:
            return update.update(**kwargs)

        # Model only ownership in unprivileged runs; use the real filesystem for
        # type checks, permission bits, atomic writes, and symlink refusal.
        fstat, lstat = os.fstat, Path.lstat

        def as_root_owned(info):
            fields = list(info)
            fields[stat.ST_UID] = fields[stat.ST_GID] = 0
            return os.stat_result(fields)

        with patch.object(update.os, "geteuid", return_value=0), \
             patch.object(update.os, "fstat", side_effect=lambda fd: as_root_owned(fstat(fd))), \
             patch.object(update.Path, "lstat", lambda path: as_root_owned(lstat(path))), \
             patch.object(update.os, "fchown"):
            return update.update(**kwargs)

    def snapshot(self):
        """Detect file creation, replacement, content/mode changes and temp-file leaks."""
        result = {}
        for path in [self.root, *self.root.rglob("*")]:
            info = path.lstat()
            if path.is_symlink():
                content = path.readlink()
            elif path.is_file():
                content = path.read_bytes()
            else:
                content = None
            result[path.relative_to(self.root)] = (info.st_ino, info.st_mode, info.st_mtime_ns, content)
        return result

    def installed(self):
        return {path: (path.read_bytes(), stat.S_IMODE(path.stat().st_mode))
                for path in (self.helper, self.config, self.catalog)}

    def assert_updated(self):
        self.assertEqual(self.installed(), {
            self.helper: (self.helper_source.read_bytes(), 0o755),
            self.config: (self.config_source.read_bytes(), 0o644),
            self.catalog: (self.catalog_source.read_bytes(), 0o644),
        })

    def test_dry_run_reports_changes_without_writing(self):
        before = self.snapshot()
        plan = self.run_update(dry_run=True)

        self.assertTrue(plan["dryRun"])
        self.assertCountEqual(plan["changed"], [str(self.helper), str(self.config), str(self.catalog)])
        self.assertIsNone(plan["backupId"])
        self.assertEqual(self.snapshot(), before)
        self.readiness.assert_not_called()

    def test_repeat_does_not_create_another_backup_or_rewrite_targets(self):
        result = self.run_update()
        self.assertTrue(result["backupId"])
        self.assert_updated()
        before = self.snapshot()

        repeated = self.run_update()

        self.assertEqual(repeated["changed"], [])
        self.assertIsNone(repeated["backupId"])
        self.assertEqual(self.snapshot(), before)

    def test_rollback_restores_contents_and_modes_and_leaves_unrelated_file(self):
        unrelated = self.libexec_dir / "other-helper"
        unrelated.write_bytes(b"unrelated\n")
        original = self.installed()
        result = self.run_update()
        self.assert_updated()
        self.assertEqual(result["readiness"], {"ready": True})
        self.readiness.assert_called_once_with()
        backup_id = result["backupId"]
        self.assertTrue(backup_id)
        self.assertEqual(stat.S_IMODE((self.backup_dir / backup_id).stat().st_mode) & 0o077, 0)

        self.run_update(rollback_id=backup_id)

        self.assertEqual(self.installed(), original)
        self.assertEqual(unrelated.read_bytes(), b"unrelated\n")

    def test_invalid_source_syntax_leaves_installation_untouched(self):
        self.config_source.write_text("def broken(:\n")
        before = self.snapshot()

        for dry_run in (True, False):
            with self.subTest(dry_run=dry_run):
                with self.assertRaises(SyntaxError):
                    self.run_update(dry_run=dry_run)
                self.assertEqual(self.snapshot(), before)

        self.readiness.assert_not_called()

    def test_failed_second_target_write_restores_first_target(self):
        original = self.installed()
        replace = os.replace
        attempted_targets = []

        def fail_second(source, destination, *args, **kwargs):
            target = Path(destination)
            if target in original:
                attempted_targets.append(target)
                if len(attempted_targets) == 2:
                    first = attempted_targets[0]
                    self.assertNotEqual(first.read_bytes(), original[first][0])
                    raise OSError("simulated target replacement failure")
            return replace(source, destination, *args, **kwargs)

        with patch.object(update.os, "replace", side_effect=fail_second):
            with self.assertRaisesRegex(OSError, "simulated target replacement failure"):
                self.run_update()

        self.assertCountEqual(attempted_targets[:2], [self.helper, self.config])
        self.assertEqual(self.installed(), original)
        self.assertEqual(self.installed(), original)
        self.readiness.assert_not_called()

    def test_refuses_target_symlink_pointing_to_unrelated_file(self):
        unrelated = self.root / "unrelated.py"
        unrelated.write_bytes(self.config.read_bytes())
        unrelated.chmod(0o640)
        self.config.unlink()
        self.config.symlink_to(unrelated)
        before = self.snapshot()

        with self.assertRaises(RuntimeError) as rejected:
            self.run_update()

        self.assertIn(str(self.config), str(rejected.exception))
        self.assertEqual(self.snapshot(), before)
        self.readiness.assert_not_called()

    def test_refuses_unmanaged_file_at_expected_target(self):
        self.config.write_text("UNRELATED = True\n")
        before = self.snapshot()

        with self.assertRaisesRegex(RuntimeError, "missing Mapache managed marker"):
            self.run_update()

        self.assertEqual(self.snapshot(), before)
        self.readiness.assert_not_called()

    def test_rollback_refuses_manifest_with_unrelated_target(self):
        backup_id = self.run_update()["backupId"]
        self.readiness.reset_mock()
        backup = self.backup_dir / backup_id
        manifest_path = backup / "manifest.json"
        manifest = json.loads(manifest_path.read_text())
        unrelated = self.libexec_dir / "unrelated.py"
        unrelated.write_bytes(b"UNRELATED = True\n")
        manifest["files"][unrelated.name] = manifest["files"][self.config.name]
        backup_file = backup / unrelated.name
        backup_file.write_bytes((backup / self.config.name).read_bytes())
        backup_file.chmod(0o600)
        manifest_path.write_text(json.dumps(manifest))
        before = self.snapshot()

        with self.assertRaisesRegex(RuntimeError, "invalid backup manifest"):
            self.run_update(rollback_id=backup_id)

        self.assertEqual(self.snapshot(), before)
        self.readiness.assert_not_called()


if __name__ == "__main__":
    unittest.main()
