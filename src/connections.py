# SPDX-License-Identifier: LGPL-2.1-or-later

import ipaddress
import json
import os
import re
import stat
import sys
import uuid
from contextlib import contextmanager
from pathlib import Path

PROFILE_NAME = re.compile(r"([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.json")


def unique_fields(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate-field")
    return obj


def validate(profile):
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
def storage_directory(*, create):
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
    if not isinstance(data, dict) or "version" in data:
        raise ValueError("invalid-profile")
    profile = {"version": 1, **data}
    validate(profile)
    identifier = str(uuid.uuid4())
    temporary = f".{identifier}.tmp"
    published = False
    warnings = []
    try:
        with storage_directory(create=True) as directory:
            fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory)
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as stream:
                    os.fchmod(fd, 0o600)
                    json.dump(profile, stream, indent=4)
                    stream.write("\n")
                    stream.flush()
                    os.fsync(fd)
                # Unlike rename, link publishes the complete file only if the destination is absent.
                os.link(temporary, identifier + ".json", src_dir_fd=directory, dst_dir_fd=directory,
                        follow_symlinks=False)
                published = True
            finally:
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
        return {"id": identifier, "warnings": warnings}
    return {"id": identifier, **profile}


def read_profile(directory, identifier):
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
            profile = json.load(stream, object_pairs_hook=unique_fields)
        except (ValueError, RecursionError) as exc:
            raise ValueError("malformed-json") from exc
    validate(profile)
    return profile


def list_connections():
    result = {"connections": [], "errors": []}
    with storage_directory(create=False) as directory:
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
                profile = read_profile(directory, identifier)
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
            print(json.dumps(create_connection(json.load(sys.stdin.buffer, object_pairs_hook=unique_fields))))
        elif sys.argv[1:] == ["list"]:
            print(json.dumps(list_connections()))
        else:
            sys.exit("unknown-operation")
    except (ValueError, RecursionError):
        sys.exit("invalid-profile")
    except FileExistsError:
        sys.exit("connection-already-exists")
    except PermissionError:
        sys.exit("storage-access-denied")
    except OSError as exc:
        sys.exit(f"storage-error: errno {exc.errno}")
