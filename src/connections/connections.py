# SPDX-License-Identifier: LGPL-2.1-or-later

import ctypes
import errno
import fcntl
import ipaddress
import json
import os
import re
import stat
import sys
import uuid
from contextlib import contextmanager
from pathlib import Path

# The UUID lives in the filename, not in the JSON document. Renaming a connection keeps its ID.
PROFILE_NAME = re.compile(r"([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json")


def reject_duplicate_fields(pairs):
    # The default JSON decoder silently keeps the last value for a repeated key.
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate-field")
    return obj


def validate_profile(profile):
    if not isinstance(profile, dict) or type(profile.get("version")) is not int:
        raise ValueError("invalid-profile")
    if profile["version"] != 1:
        raise ValueError("unsupported-version")
    if profile.get("type") != "ssh" or profile.get("authentication") not in ("config", "identity"):
        raise ValueError("invalid-profile")

    strings = {"name", "host"}
    if "user" in profile:
        strings.add("user")
    if profile["authentication"] == "identity":
        strings.add("identityFile")
    if profile.keys() - strings - {"version", "type", "authentication", "port"}:
        raise ValueError("invalid-profile")
    for field in strings:
        value = profile.get(field)
        if not isinstance(value, str) or not value.strip() or not value.isprintable():
            raise ValueError("invalid-profile")
        if field in ("host", "user") and (value.startswith("-") or any(c.isspace() for c in value)):
            raise ValueError("invalid-profile")
    host = profile["host"]
    if any(c in host for c in "@/\\"):
        raise ValueError("invalid-profile")
    # Allow IPv6 literals, but keep the port separate from the host.
    if ":" in host:
        try:
            ipaddress.IPv6Address(host)
        except ipaddress.AddressValueError as exc:
            raise ValueError("invalid-profile") from exc
    if "identityFile" in profile and not os.path.isabs(profile["identityFile"]):
        raise ValueError("invalid-profile")
    if "port" in profile and (type(profile["port"]) is not int or not 1 <= profile["port"] <= 65535):
        raise ValueError("invalid-profile")


@contextmanager
def open_storage_directory(*, create):
    base = Path(os.getenv("XDG_CONFIG_HOME") or "")
    if not base.is_absolute():
        base = Path.home() / ".config"
    if not base.is_absolute():
        raise PermissionError("invalid-home")

    # Resolve each component relative to an open directory, never through a symlink.
    flags = os.O_DIRECTORY | os.O_NOFOLLOW
    directory = os.open("/", flags | os.O_PATH)
    try:
        parts = (*base.parts[1:], "cockpit-rsync", "connections")
        for index, part in enumerate(parts):
            # O_PATH suffices for traversal, but listing, locking and fsync need a readable directory.
            mode = flags | (os.O_RDONLY if index == len(parts) - 1 else os.O_PATH)
            try:
                child = os.open(part, mode, dir_fd=directory)
            except FileNotFoundError:
                if not create:
                    yield None
                    return
                try:
                    os.mkdir(part, 0o700, dir_fd=directory)
                except FileExistsError:
                    pass  # Another creator won the race; still open with O_NOFOLLOW.
                child = os.open(part, mode, dir_fd=directory)
            os.close(directory)
            directory = child
        info = os.fstat(directory)
        if info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o700:
            raise PermissionError("unsafe-directory")
        yield directory
    finally:
        os.close(directory)


def create_connection(data):
    return save_connection(data, original=None)


def update_connection(original, data):
    if not isinstance(original, dict):
        raise ValueError("invalid-profile")
    identifier = original.get("id")
    if not isinstance(identifier, str) or not PROFILE_NAME.fullmatch(identifier + ".json"):
        raise ValueError("invalid-profile")
    validate_profile({k: v for k, v in original.items() if k != "id"})
    return save_connection(data, original=original)


def exchange_profile_files(directory, temporary, filename):
    # Linux RENAME_EXCHANGE (2) requires both names to exist. Unlike os.replace(),
    # it cannot recreate a profile removed after the last check.
    libc = ctypes.CDLL(None, use_errno=True)
    if not hasattr(libc, "renameat2"):
        raise OSError(errno.ENOSYS, "renameat2")
    if libc.renameat2(directory, os.fsencode(temporary), directory, os.fsencode(filename), 2):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def save_connection(data, *, original):
    if not isinstance(data, dict) or "version" in data:
        raise ValueError("invalid-profile")
    profile = {"version": 1, **data}
    validate_profile(profile)
    editing = original is not None
    identifier = original["id"] if editing else str(uuid.uuid4())
    filename = identifier + ".json"
    temporary = f".{identifier}.{os.getpid()}.tmp" if editing else f".{identifier}.tmp"
    published = False
    warnings = []
    try:
        with open_storage_directory(create=not editing) as directory:
            if editing:
                if directory is None:
                    raise FileNotFoundError
                # Lock the stable directory, not the inode that is about to be replaced.
                fcntl.flock(directory, fcntl.LOCK_EX)
                try:
                    current, info = read_profile(directory, identifier)
                except ValueError as exc:
                    raise ValueError("connection-conflict") from exc
                # Compare with the snapshot loaded by the editor, not the proposed changes.
                if {"id": identifier, **current} != original:
                    raise ValueError("connection-conflict")
                if current == profile:
                    return original
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as stream:
                    if editing and os.fstat(fd).st_gid != info.st_gid:
                        os.fchown(fd, -1, info.st_gid)
                    os.fchmod(fd, 0o600)
                    json.dump(profile, stream, indent=4)
                    stream.write("\n")
                    stream.flush()
                    os.fsync(fd)
                if editing:
                    # Catch changes by external writers while the replacement was staged.
                    latest = os.stat(filename, dir_fd=directory, follow_symlinks=False)
                    if not os.path.samestat(info, latest) or info.st_ctime_ns != latest.st_ctime_ns:
                        raise ValueError("connection-conflict")
                    exchange_profile_files(directory, temporary, filename)
                else:
                    # A hard link publishes the complete file without overwriting an existing UUID.
                    os.link(temporary, filename, src_dir_fd=directory, dst_dir_fd=directory, follow_symlinks=False)
                published = True
            finally:
                # After an exchange this name holds the old profile; after a link it is an extra name.
                try:
                    os.unlink(temporary, dir_fd=directory)
                except OSError:
                    # Preserve any pending write/link error, and still sync a published entry.
                    warnings.append("cleanup-failed")
            os.fsync(directory)
    except OSError:
        if not published:
            raise
        warnings.append("durability-uncertain")
    if warnings:
        # The new profile is already visible. Return its ID so the caller can verify it without retrying.
        return {"id": identifier, "warnings": warnings}
    return {"id": identifier, **profile}


def read_profile(directory, identifier):
    # O_NONBLOCK prevents a FIFO from hanging the helper before we can check the file type.
    fd = os.open(identifier + ".json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(fd, "rb") as stream:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or stat.S_IMODE(info.st_mode) != 0o600:
            raise ValueError("unsafe-file")
        # During publication the staging name can still point at the same inode.
        if info.st_nlink == 2:
            try:
                staging = os.stat(f".{identifier}.tmp", dir_fd=directory, follow_symlinks=False)
            except FileNotFoundError:
                if os.fstat(fd).st_nlink != 1:
                    raise ValueError("unsafe-file") from None
            else:
                if not os.path.samestat(info, staging):
                    raise ValueError("unsafe-file")
        elif info.st_nlink != 1:
            raise ValueError("unsafe-file")
        try:
            profile = json.load(stream, object_pairs_hook=reject_duplicate_fields)
        except (ValueError, RecursionError) as exc:
            raise ValueError("malformed-json") from exc
    validate_profile(profile)
    return profile, info


def list_connections():
    # Report individual bad files alongside valid profiles, but let directory access failures propagate.
    result = {"connections": [], "errors": []}
    with open_storage_directory(create=False) as directory:
        if directory is None:
            return result
        for filename in sorted(os.listdir(directory)):
            if not filename.endswith(".json"):
                continue
            match = PROFILE_NAME.fullmatch(filename)
            if not match:
                result["errors"].append({"id": None, "reason": "unsafe-filename"})
                continue
            identifier = match[1]
            try:
                profile, _ = read_profile(directory, identifier)
            except OSError:
                reason = "unreadable-file"
            except ValueError as exc:
                reason = str(exc)
            else:
                result["connections"].append({"id": identifier, **profile})
                continue
            result["errors"].append({"id": identifier, "reason": reason})
    return result


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["create"]:
            print(json.dumps(create_connection(
                json.load(sys.stdin.buffer, object_pairs_hook=reject_duplicate_fields)
            )))
        elif sys.argv[1:] == ["update"]:
            request = json.load(sys.stdin.buffer, object_pairs_hook=reject_duplicate_fields)
            if not isinstance(request, dict) or request.keys() != {"original", "data"}:
                sys.exit("invalid-profile")
            print(json.dumps(update_connection(request["original"], request["data"])))
        elif sys.argv[1:] == ["list"]:
            print(json.dumps(list_connections()))
        else:
            sys.exit("unknown-operation")
    except (ValueError, RecursionError) as exc:
        if str(exc) == "connection-conflict":
            sys.exit("connection-conflict")
        sys.exit("invalid-profile")
    except FileNotFoundError:
        sys.exit("connection-not-found")
    except FileExistsError:
        sys.exit("connection-already-exists")
    except PermissionError:
        sys.exit("storage-access-denied")
    except OSError as exc:
        sys.exit(f"storage-error: errno {exc.errno}")
