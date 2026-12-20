# SPDX-License-Identifier: LGPL-2.1-or-later

import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
import uuid
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from unittest.mock import patch

from src.connections import connections

CONFIG = {"name": "Home NAS", "type": "ssh", "host": "nas_alias", "authentication": "config"}
EMPTY = {"connections": [], "errors": []}


class TestConnections(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.config = self.home / "xdg" / "config"
        self.directory = self.config / "cockpit-rsync" / "connections"
        env = patch.dict(os.environ, HOME=str(self.home), XDG_CONFIG_HOME=str(self.config))
        env.start()
        self.addCleanup(env.stop)

    def test_empty_storage(self):
        self.assertEqual(connections.list_connections(), EMPTY)
        self.assertFalse(self.config.exists())
        self.directory.mkdir(mode=0o700, parents=True)
        self.assertEqual(connections.list_connections(), EMPTY)
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_xdg_fallback(self):
        for value in (None, "", "relative"):
            with self.subTest(value=value):
                if value is None:
                    del os.environ["XDG_CONFIG_HOME"]
                else:
                    os.environ["XDG_CONFIG_HOME"] = value
                saved = connections.create_connection(CONFIG)
                path = self.home / ".config/cockpit-rsync/connections" / (saved["id"] + ".json")
                self.assertTrue(path.is_file())
                self.assertIn(saved, connections.list_connections()["connections"])
        self.assertFalse(self.config.exists())

    def test_round_trip(self):
        identity = dict(CONFIG, authentication="identity", identityFile=str(self.home / "nonexistent path"),
                        host="backup.example.org", port=2222, user="backup")
        saved = []
        for data in (CONFIG, identity, dict(CONFIG, host="192.0.2.1", port=1),
                     dict(CONFIG, host="2001:db8::1", port=65535)):
            profile = connections.create_connection(data)
            saved.append(profile)
            self.assertEqual(uuid.UUID(profile["id"]).version, 4)
            self.assertEqual(profile, dict(data, version=1, id=profile["id"]))
            path = self.directory / (profile["id"] + ".json")
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertEqual(json.loads(path.read_bytes()), dict(data, version=1))
        self.assertEqual(stat.S_IMODE(self.directory.stat().st_mode), 0o700)
        result = connections.list_connections()
        self.assertCountEqual(result["connections"], saved)
        self.assertEqual(result["errors"], [])
        self.assertFalse(Path(identity["identityFile"]).exists())

    def test_hosts(self):
        for host in ("192.168.1.100", "backup.example.com", "localhost", "nas", "nas_alias", "backup-server",
                     "2001:db8::1", "::1"):
            with self.subTest(host=host):
                connections.validate_profile(dict(CONFIG, version=1, host=host))
        for host in ("backup@nas", "nas:/folder", "ssh://host", "/home/user", "host:2222", "host with spaces",
                     "", "   ", "-nas", "nas\x00", "nas\n", "nas\\folder", "[::1]:2222"):
            with self.subTest(host=host), self.assertRaisesRegex(ValueError, "^invalid-profile$"):
                connections.validate_profile(dict(CONFIG, version=1, host=host))

    def test_invalid_input_creates_nothing(self):
        invalid = [{k: v for k, v in CONFIG.items() if k != key} for key in CONFIG]
        invalid.extend(dict(CONFIG, port=p) for p in (0, -1, 65536, True, "22", 1.5, None))
        invalid.extend(dict(CONFIG, authentication="identity", identityFile=p)
                       for p in ("", "relative", "~/key", "/multiline\ncontent", None))
        for key in ("password", "passphrase", "privateKey", "token", "args", "identityFile", "id", "version"):
            invalid.append({**CONFIG, key: "not-stored"})
        invalid.extend([
            dict(CONFIG, name=" "), dict(CONFIG, host=""), dict(CONFIG, user=False),
            dict(CONFIG, type="daemon"), dict(CONFIG, authentication="password"),
            dict(CONFIG, authentication="identity"), dict(CONFIG, host="-oOption"), dict(CONFIG, user="two words"),
        ])
        for data in invalid:
            with self.subTest(data=data), self.assertRaises(ValueError):
                connections.create_connection(data)
        self.assertFalse(self.config.exists())

    def test_invalid_files_preserved(self):
        valid = connections.create_connection(CONFIG)
        fixtures = [
            ("malformed-json", b'{"name":"not-disclosed"'),
            ("malformed-json", b'{"version":1,"version":2}'),
            ("unsupported-version", json.dumps(dict(CONFIG, version=2)).encode()),
            ("invalid-profile", json.dumps(dict(CONFIG, version=True)).encode()),
            ("invalid-profile", json.dumps(dict(CONFIG, version=1, password="not-disclosed")).encode()),
            ("invalid-profile", json.dumps(CONFIG).encode()),
        ]
        errors = []
        for reason, content in fixtures:
            identifier = str(uuid.uuid4())
            path = self.directory / (identifier + ".json")
            path.write_bytes(content)
            path.chmod(0o600)
            errors.append({"id": identifier, "reason": reason})
        (self.directory / "not-disclosed.json").write_bytes(b"{}")
        errors.append({"id": None, "reason": "unsafe-filename"})
        before = {p: p.read_bytes() for p in self.directory.iterdir()}
        result = connections.list_connections()
        self.assertEqual(result["connections"], [valid])
        self.assertCountEqual(result["errors"], errors)
        self.assertEqual({p: p.read_bytes() for p in self.directory.iterdir()}, before)

    def test_unsafe_files(self):
        valid = connections.create_connection(CONFIG)
        target = self.directory / (valid["id"] + ".json")
        link = self.directory / (str(uuid.uuid4()) + ".json")
        link.symlink_to(target)
        fifo = self.directory / (str(uuid.uuid4()) + ".json")
        os.mkfifo(fifo, 0o600)
        result = connections.list_connections()
        self.assertEqual(result["connections"], [valid])
        self.assertCountEqual([e["id"] for e in result["errors"]], [link.stem, fifo.stem])
        self.assertTrue(link.is_symlink())
        target.chmod(0o644)
        self.assertEqual(connections.list_connections()["connections"], [])
        self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o644)
        target.chmod(0o600)
        os.link(target, self.home / "other")
        self.assertEqual(connections.list_connections()["connections"], [])

    def test_directory_symlink(self):
        self.directory.parent.mkdir(parents=True)
        self.directory.symlink_to(self.home)
        with self.assertRaises(OSError):
            connections.create_connection(CONFIG)
        with self.assertRaises(OSError):
            connections.list_connections()
        self.assertEqual(list(self.home.glob("*.json")), [])

    def test_directory_access_denied(self):
        self.directory.mkdir(parents=True)
        self.directory.chmod(0o755)
        with self.assertRaises(PermissionError):
            connections.create_connection(CONFIG)
        with self.assertRaises(PermissionError):
            connections.list_connections()
        self.assertEqual(list(self.directory.iterdir()), [])
        self.directory.chmod(0o700)
        with patch.object(os, "listdir", side_effect=PermissionError), self.assertRaises(PermissionError):
            connections.list_connections()

    def test_collision_and_failed_publication(self):
        saved = connections.create_connection(CONFIG)
        path = self.directory / (saved["id"] + ".json")
        before = path.read_bytes()
        with patch.object(uuid, "uuid4", return_value=uuid.UUID(saved["id"])), self.assertRaises(FileExistsError):
            connections.create_connection(dict(CONFIG, name="Different"))
        with patch.object(os, "link", side_effect=OSError), self.assertRaises(OSError):
            connections.create_connection(CONFIG)
        self.assertEqual(list(self.directory.iterdir()), [path])
        self.assertEqual(path.read_bytes(), before)

    def test_file_sync_failure(self):
        with patch.object(os, "fsync", side_effect=OSError("sync")), self.assertRaisesRegex(OSError, "sync"):
            connections.create_connection(CONFIG)
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_cleanup_does_not_mask_publication_failure(self):
        with patch.object(os, "link", side_effect=FileExistsError), patch.object(os, "unlink", side_effect=OSError):
            with self.assertRaises(FileExistsError):
                connections.create_connection(CONFIG)
        self.assertEqual(connections.list_connections(), EMPTY)

    def test_post_publication_failures(self):
        unlink = os.unlink
        fsync = os.fsync

        def fail_directory_sync(fd):
            if stat.S_ISDIR(os.fstat(fd).st_mode):
                raise OSError("directory sync")
            fsync(fd)

        for cleanup, sync, expected in (
            (True, False, ["cleanup-failed"]),
            (False, True, ["durability-uncertain"]),
            (True, True, ["cleanup-failed", "durability-uncertain"]),
        ):
            with self.subTest(warnings=expected):
                sync_file = fail_directory_sync if sync else fsync
                with patch.object(os, "unlink", side_effect=OSError if cleanup else unlink), \
                        patch.object(os, "fsync", side_effect=sync_file) as mocked_sync:
                    result = connections.create_connection(CONFIG)
                self.assertEqual(mocked_sync.call_count, 2)
                self.assertEqual(result["warnings"], expected)
                saved = dict(CONFIG, version=1, id=result["id"])
                self.assertIn(saved, connections.list_connections()["connections"])
                self.assertEqual((self.directory / f".{result['id']}.tmp").exists(), cleanup)

    def test_atomic_publication(self):
        link = os.link

        def publish(source, destination, **kwargs):
            self.assertEqual(connections.list_connections(), EMPTY)
            self.assertEqual(json.loads((self.directory / source).read_bytes()), dict(CONFIG, version=1))
            link(source, destination, **kwargs)
            published = dict(CONFIG, version=1, id=Path(destination).stem)
            self.assertEqual(connections.list_connections(), {"connections": [published], "errors": []})

        with patch.object(os, "link", publish):
            connections.create_connection(CONFIG)

    def test_concurrent_creation(self):
        with ThreadPoolExecutor(max_workers=4) as pool:
            saved = list(pool.map(connections.create_connection, [CONFIG] * 12))
        self.assertEqual(len({p["id"] for p in saved}), len(saved))
        self.assertCountEqual(connections.list_connections()["connections"], saved)

    def test_update_round_trip(self):
        original = connections.create_connection(CONFIG)
        other = connections.create_connection(dict(CONFIG, name="Other"))
        path = self.directory / (original["id"] + ".json")
        unrelated = self.directory / (other["id"] + ".json")
        before = path.stat()
        untouched = unrelated.read_bytes()
        identity = dict(CONFIG, name="Archive", host="::1", port=2222, user="archive",
                        authentication="identity", identityFile="/nonexistent/identity")
        with patch.object(uuid, "uuid4", side_effect=AssertionError):
            self.assertEqual(connections.update_connection(original, CONFIG), original)
            self.assertEqual(path.stat().st_ino, before.st_ino)
            updated = connections.update_connection(original, identity)
            self.assertEqual(updated, dict(identity, version=1, id=original["id"]))
            self.assertEqual(json.loads(path.read_bytes()), dict(identity, version=1))
            self.assertEqual(connections.update_connection(updated, CONFIG), original)
        self.assertEqual(json.loads(path.read_bytes()), dict(CONFIG, version=1))
        self.assertEqual(path.stat().st_uid, before.st_uid)
        self.assertEqual(path.stat().st_gid, before.st_gid)
        self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        self.assertEqual(unrelated.read_bytes(), untouched)
        self.assertCountEqual(self.directory.iterdir(), [path, unrelated])

    def test_invalid_update_targets(self):
        original = dict(CONFIG, version=1, id=str(uuid.uuid4()))
        for identifier in ("../other", "", None, "not-a-uuid"):
            with self.subTest(identifier=identifier), self.assertRaises(ValueError):
                connections.update_connection(dict(original, id=identifier), CONFIG)
        with self.assertRaises(FileNotFoundError):
            connections.update_connection(original, CONFIG)
        self.assertFalse(self.config.exists())
        self.directory.mkdir(parents=True, mode=0o700)
        path = self.directory / (original["id"] + ".json")
        for content in (b"{", json.dumps(dict(CONFIG, version=2)).encode()):
            path.write_bytes(content)
            path.chmod(0o600)
            with self.assertRaisesRegex(ValueError, "connection-conflict"):
                connections.update_connection(original, dict(CONFIG, host="other"))
            self.assertEqual(path.read_bytes(), content)
        path.unlink()
        path.symlink_to(self.home / "missing")
        with self.assertRaises(OSError):
            connections.update_connection(original, CONFIG)
        self.assertTrue(path.is_symlink())

    def test_concurrent_updates(self):
        original = connections.create_connection(CONFIG)

        def edit(name):
            return connections.update_connection(original, dict(CONFIG, name=name))

        with ThreadPoolExecutor(max_workers=2) as pool:
            futures = [pool.submit(edit, name) for name in ("First", "Second")]
        winners = [f.result() for f in futures if not f.exception()]
        self.assertEqual(len(winners), 1)
        self.assertEqual([str(f.exception()) for f in futures if f.exception()], ["connection-conflict"])
        self.assertEqual(connections.list_connections()["connections"], winners)

    def test_update_failure(self):
        original = connections.create_connection(CONFIG)
        path = self.directory / (original["id"] + ".json")
        before = path.read_bytes()
        change = dict(CONFIG, host="changed")
        with patch.object(connections, "exchange_profile_files", side_effect=OSError), self.assertRaises(OSError):
            connections.update_connection(original, change)
        with patch.object(os, "fsync", side_effect=OSError), self.assertRaises(OSError):
            connections.update_connection(original, change)
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(list(self.directory.iterdir()), [path])

        exchange = connections.exchange_profile_files

        def disappear(*args):
            path.unlink()
            exchange(*args)

        with patch.object(connections, "exchange_profile_files", disappear), self.assertRaises(FileNotFoundError):
            connections.update_connection(original, change)
        self.assertEqual(list(self.directory.iterdir()), [])

    def test_update_warning(self):
        original = connections.create_connection(CONFIG)
        with patch.object(os, "fsync", side_effect=[None, OSError()]):
            result = connections.update_connection(original, dict(CONFIG, host="changed"))
        self.assertEqual(result, {"id": original["id"], "warnings": ["durability-uncertain"]})
        self.assertEqual(connections.list_connections()["connections"], [dict(original, host="changed")])

    def test_helper_protocol(self):
        command = [sys.executable, "-c", Path(connections.__file__).read_text()]
        failed = subprocess.run([*command, "create"], input=json.dumps(dict(CONFIG, password="not-disclosed")),
                                text=True, capture_output=True, check=False)
        self.assertNotEqual(failed.returncode, 0)
        self.assertEqual(failed.stderr.strip(), "invalid-profile")
        self.assertEqual(failed.stdout, "")
        saved = subprocess.check_output([*command, "create"], input=json.dumps(CONFIG), text=True)
        result = subprocess.check_output([*command, "list"], text=True)
        self.assertEqual(json.loads(result), {"connections": [json.loads(saved)], "errors": []})
        request = json.dumps({"original": json.loads(saved), "data": dict(CONFIG, host="changed")})
        updated = subprocess.check_output([*command, "update"], input=request, text=True)
        self.assertEqual(json.loads(updated), dict(json.loads(saved), host="changed"))
        stale = subprocess.run([*command, "update"], input=request, text=True, capture_output=True, check=False)
        self.assertNotEqual(stale.returncode, 0)
        self.assertEqual(stale.stderr.strip(), "connection-conflict")
