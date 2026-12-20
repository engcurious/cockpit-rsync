# SPDX-License-Identifier: LGPL-2.1-or-later

import io
import json
import os
import signal
import subprocess
import sys
import tempfile
import tracemalloc
import unittest
from pathlib import Path
from unittest.mock import patch

from src.rsync import rsync


class TestPreview(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.src = self.root / "source ü "
        self.dst = self.root / "destination"
        self.src.mkdir()
        self.dst.mkdir()
        self.request = dict(sources=[str(self.src) + "/"], destination=str(self.dst),
                            recursive=True, times=False, perms=False, links=False)

    def snapshot(self):
        result = {}
        for path in self.root.rglob("*"):
            st = path.lstat()
            data = os.readlink(path) if path.is_symlink() else path.read_bytes() if path.is_file() else None
            result[path] = (st.st_mode, st.st_mtime_ns, st.st_ctime_ns, st.st_ino, data)
        return result

    def preview(self, **options):
        before = self.snapshot()
        try:
            return rsync.run_preview({**self.request, **options})
        finally:
            self.assertEqual(before, self.snapshot())

    def test_validation(self):
        for invalid in (None, {}, [], dict(self.request, delete=True), dict(self.request, times=1),
                        dict(self.request, perms="false"), dict(self.request, recursive=False),
                        dict(self.request, sources=[]), dict(self.request, sources=str(self.src)),
                        dict(self.request, destination=[str(self.dst)])):
            with self.subTest(invalid=invalid), self.assertRaises(rsync.PreviewError):
                rsync.build_preview_command(invalid)
        (self.src / "file").touch()
        for path in ("", "host:/path", "rsync://host/path", "relative", "/tmp/\0", None,
                     str(self.src / "file"), str(self.root / "missing")):
            with self.subTest(path=path), self.assertRaises(rsync.PreviewError):
                rsync.build_preview_command(dict(self.request, sources=[str(self.src), path]))
        with patch("sys.stdin", io.StringIO('{"times":true,"times":false}')):
            self.assertEqual(rsync.main()["error"], "invalid-request")

    def test_overlap(self):
        alias = self.root / "alias"
        alias.symlink_to(self.src)
        (self.src / "sub").mkdir()
        for destination in (self.src, alias, alias / "sub", self.root):
            with self.assertRaisesRegex(rsync.PreviewError, "overlap"):
                self.preview(destination=str(destination))

    def test_arguments_and_trailing_slashes(self):
        second = self.root / "second"
        second.mkdir()
        (second / "child").touch()
        (self.src / "file").touch()
        sources = [str(second), str(self.src) + "/"]
        result = self.preview(sources=sources)
        self.assertEqual(result["command"], [
            "/usr/bin/rsync", "--dry-run", "--itemize-changes", "--out-format=CHANGE|%i|%l|%n",
            "--info=nonreg0", "--recursive", "--", *sources, str(self.dst),
        ])
        self.assertCountEqual([e["path"] for e in result["entries"]], ["second/", "second/child", "file"])
        self.assertEqual(result["summary"]["newDirectories"], 1)
        for key in ("times", "links", "perms"):
            args = rsync.build_preview_command({**self.request, key: True})
            self.assertEqual(args[6:8], ["--" + key, "--"])

    def test_changes(self):
        name = "  a|b|ü\t\n\\#012\r "
        (self.src / name).write_bytes(b"abc")
        (self.src / "link").symlink_to(name)
        (self.src / "changed").write_bytes(b"new data")
        (self.dst / "changed").write_bytes(b"old")
        for directory in (self.src, self.dst):
            (directory / "mode").touch()
        (self.src / "mode").chmod(0o700)
        (self.dst / "mode").chmod(0o600)
        self.assertEqual(self.preview()["summary"]["total"], 2)
        result = self.preview(links=True, perms=True)
        self.assertEqual(result["summary"]["fileBytes"], 11)
        entries = {e["path"]: e["change"] for e in result["entries"]}
        self.assertEqual(entries, {name: "newFiles", "changed": "updatedFiles", "mode": "metadataChanges",
                                   "link": "symbolicLinks"})
        self.assertIn({"change": "newFiles", "size": 3, "path": name}, result["entries"])
        self.assertFalse(result["truncated"])

    def test_unchanged(self):
        for directory in (self.src, self.dst):
            (directory / "same").write_bytes(b"same")
            os.utime(directory / "same", (100, 100))
            os.utime(directory, (100, 100))
        summary = self.preview(times=True)["summary"]
        self.assertEqual((summary["total"], summary["fileBytes"]), (0, 0))

    def test_errors(self):
        for error, reason in [(FileNotFoundError(), "missing-rsync"), (PermissionError(), "execution-error")]:
            with patch("subprocess.Popen", side_effect=error), self.assertRaisesRegex(rsync.PreviewError, reason):
                self.preview()
        with patch("pathlib.Path.resolve", side_effect=PermissionError("denied")), \
                self.assertRaisesRegex(rsync.PreviewError, "directory-error"):
            self.preview()

    def test_channel_termination(self):
        spawn = subprocess.Popen

        def cancel_at_launch(*args, **kwargs):
            nonlocal child
            child = spawn(*args, **kwargs)
            os.kill(os.getpid(), signal.SIGTERM)
            return child

        child = None
        with patch("subprocess.Popen", cancel_at_launch), self.assertRaisesRegex(rsync.PreviewError, "cancelled"):
            self.preview()
        with self.assertRaises(ChildProcessError):
            os.waitpid(child.pid, os.WNOHANG)
        with self.assertRaises(ProcessLookupError):
            os.killpg(child.pid, 0)


class TestOutput(unittest.TestCase):
    def collect(self, script):
        with subprocess.Popen([sys.executable, "-c", script], stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
            return rsync.summarize_changes(rsync.stream_rsync_records(proc, lambda: False))

    def test_malformed(self):
        for line in (b"unexpected", b"CHANGE|invalid|1|file", b"CHANGE|>f+++++++++|-1|file",
                     b"CHANGE|>f+++++++++|1|", b"CHANGE|>f+++++++++|0|" + b"x" * 17000):
            with self.assertRaisesRegex(rsync.PreviewError, "unexpected-output"):
                rsync.summarize_changes([line])
        with self.assertRaisesRegex(rsync.PreviewError, "unexpected-output"):
            self.collect("print('CHANGE|>f+++++++++|3|cut', end='')")

    def test_partial_failure(self):
        with self.assertRaises(rsync.PreviewError) as error:
            self.collect("import sys; print('CHANGE|>f+++++++++|1|x'); sys.stderr.write('x'*200000); sys.exit(23)")
        reason, detail, status = error.exception.args
        self.assertEqual((reason, status), ("rsync-error", 23))
        self.assertEqual(len(detail), 4096)

    def test_progress(self):
        lines = [
            b"CHANGE|>f+++++++++|7|new", b"CHANGE|cd+++++++++|4096|sub/", None, None,
            b"CHANGE|.f...p.....|20|mode", b"CHANGE|cL+++++++++|10|link",
            b"CHANGE|>f.s.......|5|updated", None, b"CHANGE|>f+++++++++|2|last",
        ]
        with patch("sys.stdout", new_callable=io.StringIO) as output:
            result = rsync.summarize_changes(lines)
        self.assertEqual([json.loads(line) for line in output.getvalue().splitlines()], [
            {"total": 2, "fileBytes": 7}, {"total": 5, "fileBytes": 12},
        ])
        self.assertEqual(result["summary"]["fileBytes"], 14)

    @patch("sys.stdout", new_callable=io.StringIO)
    def test_large_stream(self, output):
        tracemalloc.start()
        self.addCleanup(tracemalloc.stop)
        result = self.collect("""
for i in range(50000):
    print(f'CHANGE|>f+++++++++|1|file{i}')
    print(f'CHANGE|>f.s.......|2|update{i}')
""")
        self.assertLess(tracemalloc.get_traced_memory()[1], 2_000_000)
        for update in output.getvalue().splitlines():
            self.assertEqual(set(json.loads(update)), {"total", "fileBytes"})
        self.assertEqual(result["summary"], dict(total=100000, fileBytes=150000, newFiles=50000, metadataChanges=0,
                                                 updatedFiles=50000, newDirectories=0, symbolicLinks=0))
        self.assertTrue(result["truncated"])
        self.assertEqual(len(result["entries"]), 100)
        self.assertEqual(result["entries"][-1]["path"], "update49")
        self.assertLess(len(json.dumps(result)), 8192)
