# SPDX-License-Identifier: LGPL-2.1-or-later

import json
import os
import re
import selectors
import signal
import subprocess
import sys
import time
from contextlib import suppress
from pathlib import Path

OPTIONS = ("recursive", "times", "perms", "links")
LIMIT = 100
MAX_RECORD = 16384
ITEM = re.compile(rb"([>.c])([fdL])(\+{9}|[.c][.s][.tT][.p][.o][.g][.uUnb][.a][.x])")
ESCAPE = re.compile(rb"\\#([0-3][0-7]{2})")


class PreviewError(Exception):
    pass


def reject_duplicate_fields(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise PreviewError("invalid-request")
    return obj


def resolve_directory(path):
    if not isinstance(path, str) or not path.startswith("/") or "\0" in path:
        raise PreviewError("invalid-path")
    path.encode("utf-8")
    try:
        resolved = Path(path).resolve(strict=True)
        if not resolved.is_dir():
            raise PreviewError("not-directory", path)
        return resolved
    except (OSError, RuntimeError) as exc:
        raise PreviewError("directory-error", str(exc)) from exc


def build_preview_command(request):
    if (not isinstance(request, dict) or request.keys() != {"sources", "destination", *OPTIONS}
            or not isinstance(request["sources"], list) or not request["sources"]
            or not all(isinstance(request[key], bool) for key in OPTIONS)):
        raise PreviewError("invalid-request")
    if not request["recursive"]:
        raise PreviewError("recursive-required")

    destination = resolve_directory(request["destination"])
    for path in request["sources"]:
        source = resolve_directory(path)
        if source == destination or source in destination.parents or destination in source.parents:
            raise PreviewError("overlap", path)

    return [
        "/usr/bin/rsync", "--dry-run", "--itemize-changes", "--out-format=CHANGE|%i|%l|%n", "--info=nonreg0",
        *("--" + key for key in OPTIONS if request[key]), "--", *request["sources"], request["destination"],
    ]


def classify_change(code):
    match = ITEM.fullmatch(code)
    if not match:
        raise PreviewError("unexpected-output")
    action, kind, flags = match.groups()
    new = flags == b"+++++++++"
    if kind == b"f" and action == b">":
        return "newFiles" if new else "updatedFiles"
    if kind == b"L" and action == b"c":
        return "symbolicLinks"
    if kind == b"d" and action == b"c" and new:
        return "newDirectories"
    if action == b"." and not new and flags != b".........":
        return "metadataChanges"
    raise PreviewError("unexpected-output")


def summarize_changes(lines):
    summary = dict(total=0, fileBytes=0, newFiles=0, updatedFiles=0,
                   newDirectories=0, metadataChanges=0, symbolicLinks=0)
    entries = []
    reported = 0
    for line in lines:
        if line is None:
            if summary["total"] != reported:
                reported = summary["total"]
                print(json.dumps({"total": reported, "fileBytes": summary["fileBytes"]}), flush=True)
            continue
        fields = line.split(b"|", 3)
        if (len(fields) != 4 or fields[0] != b"CHANGE" or not fields[2].isdigit()
                or len(fields[2]) > 19 or not fields[3] or len(line) > MAX_RECORD or b"\0" in line):
            raise PreviewError("unexpected-output")
        _, code, length, name = fields
        change = classify_change(code)
        summary["total"] += 1
        summary[change] += 1
        if change in ("newFiles", "updatedFiles"):
            summary["fileBytes"] += int(length)
        if len(entries) < LIMIT:
            # rsync escapes bytes, including a literal backslash before #ooo. Decode exactly once.
            raw = ESCAPE.sub(lambda m: bytes([int(m[1], 8)]), name)
            entry = {"change": change, "path": raw.decode("utf-8", "backslashreplace")}
            if code[1:2] == b"f":
                entry["size"] = int(length)
            entries.append(entry)
    return {"summary": summary, "entries": entries, "truncated": summary["total"] > LIMIT}


def stream_rsync_records(proc, cancelled):
    pending = b""
    diagnostic = bytearray()
    with selectors.DefaultSelector() as pipes:
        pipes.register(proc.stdout, selectors.EVENT_READ)
        pipes.register(proc.stderr, selectors.EVENT_READ)
        next_update = time.monotonic() + 1
        while pipes.get_map():
            if cancelled():
                raise PreviewError("cancelled")
            for key, _ in pipes.select(0.2):
                chunk = os.read(key.fd, 65536)
                if not chunk:
                    pipes.unregister(key.fd)
                elif key.fileobj is proc.stderr:
                    diagnostic.extend(chunk[:4096 - len(diagnostic)])
                else:
                    *lines, pending = (pending + chunk).split(b"\n")
                    if len(pending) > MAX_RECORD:
                        raise PreviewError("unexpected-output")
                    yield from lines
            # Tick between batches, including idle periods, not once per file.
            if time.monotonic() >= next_update:
                yield None
                next_update = time.monotonic() + 1
    while proc.poll() is None:
        if cancelled():
            raise PreviewError("cancelled")
        with suppress(subprocess.TimeoutExpired):
            proc.wait(timeout=0.2)
    if proc.returncode or diagnostic:
        raise PreviewError("rsync-error", diagnostic.decode("utf-8", "replace"), proc.returncode)
    if pending:
        raise PreviewError("unexpected-output")


def run_preview(request):
    args = build_preview_command(request)
    cancelled = False

    # Cockpit closes the channel with SIGTERM. Don't interrupt Popen before we own the child.
    def cancel(signum, frame):
        nonlocal cancelled
        cancelled = True

    previous = signal.signal(signal.SIGTERM, cancel)
    try:
        with subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                              env={"LC_ALL": "C"}, start_new_session=True) as proc:
            try:
                result = summarize_changes(stream_rsync_records(proc, lambda: cancelled))
            finally:
                if proc.returncode is None:
                    # A local rsync also forks a receiver and generator.
                    with suppress(ProcessLookupError):
                        os.killpg(proc.pid, signal.SIGKILL)
                    proc.wait()
    except FileNotFoundError as exc:
        raise PreviewError("missing-rsync") from exc
    except OSError as exc:
        raise PreviewError("execution-error", str(exc)) from exc
    finally:
        signal.signal(signal.SIGTERM, previous)
    if cancelled:
        raise PreviewError("cancelled")
    return {**result, "command": args}


def main():
    try:
        return run_preview(json.load(sys.stdin, object_pairs_hook=reject_duplicate_fields))
    except (ValueError, RecursionError):
        return {"error": "invalid-request"}
    except PreviewError as exc:
        reason, *details = exc.args
        return {"error": reason, "detail": details[0][:4096] if details else "",
                "status": details[1] if len(details) > 1 else None}


if __name__ == "__main__":
    # Only progress messages end in a newline. Cockpit returns the remaining JSON on exit.
    sys.stdout.write(json.dumps(main()))
