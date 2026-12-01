#!/usr/bin/env python3
"""Refresh only the installed Mapache helper and guest configuration module.

Inspect the plan with --dry-run, then run locally with sudo. Keep the printed
backupId to restore the replaced files with sudo update.py --rollback BACKUP_ID.
Readiness is reported separately: an unhealthy host does not undo file changes.
"""

import argparse
from dataclasses import dataclass
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
import uuid

SOURCE_DIR = Path(__file__).resolve().parent
LIBEXEC_DIR = Path("/usr/local/libexec")
CONFIG_DIR = Path("/etc/mapache-vm")
BACKUP_DIR = Path("/etc/mapache-vm/update-backups")
MANAGED = {
    "mapache-vm-helper": ("helper.py", 0o755, b"Forced-command boundary"),
    "mapache_guest_config.py": ("mapache_guest_config.py", 0o644, b"Managed guest configuration"),
    "release-catalog.json": ("release-catalog.json", 0o644, b'"imageName": "mapache-remote-guest"'),
}


@dataclass(frozen=True)
class Snapshot:
    content: bytes
    mode: int
    uid: int = 0
    gid: int = 0


def _check_directory(path, *, private=False):
    info = path.lstat()
    mode = stat.S_IMODE(info.st_mode)
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or mode & 0o022
            or (private and mode != 0o700)):
        raise RuntimeError(f"unsafe updater directory: {path}")


def _check_file(info, path, *, private=False):
    mode = stat.S_IMODE(info.st_mode)
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or mode & 0o022
            or (private and mode != 0o600)):
        raise RuntimeError(f"expected a safe {'private ' if private else ''}root-owned regular file: {path}")


def _read_file(path, *, private=False):
    try:
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode):
            raise RuntimeError(f"cannot safely open symlink: {path}")
        _check_file(info, path, private=private)
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError as error:
        raise RuntimeError(f"cannot safely open {path}: {error}") from error
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(stream.fileno())
        _check_file(info, path, private=private)
        return Snapshot(stream.read(), stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid)


def _require_marker(content, name, path):
    if MANAGED[name][2] not in content:
        raise RuntimeError(f"missing Mapache managed marker: {path}")


def _target_dir(name, libexec_dir, config_dir):
    return config_dir if name == "release-catalog.json" else libexec_dir


def _installed(libexec_dir, config_dir=CONFIG_DIR):
    _check_directory(libexec_dir)
    _check_directory(config_dir)
    snapshots = {}
    for name in MANAGED:
        path = _target_dir(name, libexec_dir, config_dir) / name
        snapshot = _read_file(path)
        _require_marker(snapshot.content, name, path)
        snapshots[name] = snapshot
    return snapshots


def _sources(source_dir):
    snapshots = {}
    for name, (filename, mode, _) in MANAGED.items():
        path = source_dir / filename
        content = path.read_bytes()
        compile(content, str(path), "exec", dont_inherit=True)
        _require_marker(content, name, path)
        snapshots[name] = Snapshot(content, mode)
    return snapshots


def _sync_dir(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def _private_write(path, content):
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(fd, "wb") as stream:
        os.fchmod(stream.fileno(), 0o600)
        stream.write(content)
        stream.flush()
        os.fsync(stream.fileno())


def _backup(backup_dir, originals):
    backup_id = uuid.uuid4().hex
    folder = backup_dir / backup_id
    folder.mkdir(mode=0o700)
    folder.chmod(0o700)
    files = {}
    for name, snapshot in originals.items():
        _private_write(folder / name, snapshot.content)
        files[name] = {"mode": snapshot.mode, "uid": snapshot.uid, "gid": snapshot.gid,
                       "sha256": hashlib.sha256(snapshot.content).hexdigest()}
    _private_write(folder / "manifest.json", json.dumps({"version": 1, "files": files}).encode())
    _sync_dir(folder)
    _sync_dir(backup_dir)
    return backup_id


def _load_backup(backup_dir, backup_id):
    folder = backup_dir / backup_id
    _check_directory(folder, private=True)
    manifest_path = folder / "manifest.json"
    try:
        manifest = json.loads(_read_file(manifest_path, private=True).content)
        files = manifest["files"]
        if (set(manifest) != {"version", "files"} or manifest["version"] != 1
                or not isinstance(files, dict) or not files or files.keys() - MANAGED.keys()):
            raise ValueError("unexpected version or target names")
        snapshots = {}
        for name in MANAGED.keys() & files.keys():
            meta = files[name]
            if (set(meta) != {"uid", "gid", "mode", "sha256"}
                    or type(meta["uid"]) is not int or meta["uid"] != 0
                    or type(meta["gid"]) is not int or not 0 <= meta["gid"] < 2**32 - 1
                    or type(meta["mode"]) is not int or not 0 <= meta["mode"] <= 0o7777
                    or meta["mode"] & 0o022):
                raise ValueError(f"invalid metadata for {name}")
            path = folder / name
            content = _read_file(path, private=True).content
            if hashlib.sha256(content).hexdigest() != meta["sha256"]:
                raise ValueError(f"content checksum mismatch for {name}")
            _require_marker(content, name, path)
            snapshots[name] = Snapshot(content, meta["mode"], meta["uid"], meta["gid"])
    except (KeyError, TypeError, ValueError) as error:
        raise RuntimeError(f"invalid backup manifest {manifest_path}: {error}") from error
    return snapshots


def _atomic_replace(path, snapshot):
    fd, tmp = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(snapshot.content)
            stream.flush()
            os.fchown(stream.fileno(), snapshot.uid, snapshot.gid)
            os.fchmod(stream.fileno(), snapshot.mode)
            os.fsync(stream.fileno())
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def _apply(libexec_dir, config_dir, changes, originals, backup_id):
    replaced = []
    try:
        for name, snapshot in changes.items():
            _atomic_replace(_target_dir(name, libexec_dir, config_dir) / name, snapshot)
            replaced.append(name)
        for directory in {_target_dir(name, libexec_dir, config_dir) for name in changes}:
            _sync_dir(directory)
    except BaseException as error:
        failures = []
        for name in reversed(replaced):
            try:
                _atomic_replace(_target_dir(name, libexec_dir, config_dir) / name, originals[name])
            except OSError as restore_error:
                failures.append(str(restore_error))
        if replaced:
            try:
                for directory in {_target_dir(name, libexec_dir, config_dir) for name in replaced}:
                    _sync_dir(directory)
            except OSError as restore_error:
                failures.append(str(restore_error))
        if failures:
            raise RuntimeError(f"update failed ({error}); automatic restore incomplete; "
                               f"backup {backup_id}: {'; '.join(failures)}") from error
        raise


def _host_readiness():
    # Do not leave bytecode files in the source checkout during a host update.
    old_setting = sys.dont_write_bytecode
    try:
        sys.dont_write_bytecode = True
        import install
    finally:
        sys.dont_write_bytecode = old_setting
    return install.readiness()


def update(*, source_dir=SOURCE_DIR, libexec_dir=LIBEXEC_DIR, config_dir=CONFIG_DIR, backup_dir=BACKUP_DIR,
           dry_run=False, rollback_id=None, readiness=None):
    """Plan, update, or roll back managed helper, seed, and release catalog files."""
    source_dir, libexec_dir, config_dir, backup_dir = map(Path, (source_dir, libexec_dir, config_dir, backup_dir))
    if rollback_id is not None:
        if dry_run or not re.fullmatch(r"[0-9a-f]{32}", rollback_id):
            raise RuntimeError("--rollback requires a valid backup ID and cannot be used with --dry-run")
    if not dry_run and os.geteuid() != 0:
        raise RuntimeError("run the updater locally with sudo (or use --dry-run)")

    desired = _sources(source_dir) if rollback_id is None else None
    result = {"changed": [], "backupId": None, "dryRun": dry_run}

    def plan(current, wanted):
        changes = {name: wanted[name] for name in MANAGED
                   if name in wanted and current[name] != wanted[name]}
        result["changed"] = [str(_target_dir(name, libexec_dir, config_dir) / name) for name in changes]
        return changes

    if dry_run:
        plan(_installed(libexec_dir, config_dir), desired)
        return result

    # Refuse unsafe installations before creating updater state. Check again
    # under the lock so the actual plan uses a serialized view of the files.
    _installed(libexec_dir, config_dir)
    _check_directory(backup_dir.parent)
    if rollback_id is None:
        try:
            backup_dir.mkdir(mode=0o700)
        except FileExistsError:
            pass
        else:
            backup_dir.chmod(0o700)
            _sync_dir(backup_dir.parent)
    _check_directory(backup_dir, private=True)
    lock = backup_dir / ".lock"
    fd = os.open(lock, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        _check_file(os.fstat(fd), lock, private=True)
        fcntl.flock(fd, fcntl.LOCK_EX)
        current = _installed(libexec_dir, config_dir)
        if rollback_id is not None:
            desired = _load_backup(backup_dir, rollback_id)
        changes = plan(current, desired)
        if changes:
            originals = {name: current[name] for name in changes}
            result["backupId"] = _backup(backup_dir, originals)
            _apply(libexec_dir, config_dir, changes, originals, result["backupId"])
    finally:
        os.close(fd)

    try:
        result["readiness"] = (_host_readiness if readiness is None else readiness)()
    except Exception as error:
        result["readinessError"] = str(error)
    return result


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--dry-run", action="store_true", help="validate and show changes without writing")
    action.add_argument("--rollback", metavar="BACKUP_ID", help="restore files from a previous update")
    args = parser.parse_args(argv)
    try:
        result = update(dry_run=args.dry_run, rollback_id=args.rollback)
    except (OSError, RuntimeError, SyntaxError, ValueError) as error:
        parser.error(str(error))
    print(json.dumps(result, indent=2, sort_keys=True))
    return 2 if "readinessError" in result or result.get("readiness", {}).get("ready") is False else 0


if __name__ == "__main__":
    raise SystemExit(main())
