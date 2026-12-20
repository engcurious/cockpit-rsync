// SPDX-License-Identifier: LGPL-2.1-or-later

import QUnit from "qunit";
import { reconstructTask, serializeTask } from "../src/tasks/tasks.ts";

const rsync = "/usr/bin/rsync";
const created = "2024-02-29T01:13:42Z";
const argv = [rsync, "--recursive", "--times", "--", "/src/", "/dest"];
const command = (args, flags = ["no-env-expand"]) => [rsync, args, flags, 0, 0, 0, 0, 0, 0, 0];
const service = {
    Description: "Daily backup",
    Type: "oneshot",
    ExecStartEx: [command(argv)],
};

QUnit.test("directory options round-trip in canonical order", assert => {
    for (let i = 0; i < 8; i++) {
        const times = Boolean(i & 1);
        const perms = Boolean(i & 2);
        const links = Boolean(i & 4);
        const args = [rsync, "--recursive"];
        if (times) args.push("--times");
        if (perms) args.push("--perms");
        if (links) args.push("--links");
        const task = reconstructTask({ ...service, ExecStartEx: [command([...args, "--", "/src/", "/dest"])] });
        assert.deepEqual(task, { name: "Daily backup", sources: ["/src/"], destination: "/dest", recursive: true, times, perms, links });
        assert.true(serializeTask(task, created).endsWith(`ExecStart=:${args.join(" ")} -- "/src/" "/dest"\n`));
    }
});

QUnit.test("regenerate the captured systemd service exactly", assert => {
    const sources = ["/tmp/cr-lab.eCd6eOnh/My Photos/", "/tmp/cr-lab.eCd6eOnh/旅行", `/tmp/cr-lab.eCd6eOnh/%h \${HOME} ;/`];
    const destination = "/tmp/cr-lab.eCd6eOnh/保存/";
    const args = [rsync, "--recursive", "--times", "--perms", "--links", "--", ...sources, destination];
    const task = reconstructTask({
        Description: "Daily 100% %h 旅行",
        Type: "oneshot",
        ExecStartEx: [command(args)],
    });
    assert.deepEqual(task.sources, sources);
    assert.strictEqual(task.destination, destination);
    assert.strictEqual(serializeTask(task, created), `# Managed by cockpit-rsync. Format: 2
# Created: 2024-02-29T01:13:42Z

[Unit]
Description=Daily 100%% %%h 旅行

[Service]
Type=oneshot
ExecStart=:/usr/bin/rsync --recursive --times --perms --links -- "/tmp/cr-lab.eCd6eOnh/My Photos/" "/tmp/cr-lab.eCd6eOnh/旅行" "/tmp/cr-lab.eCd6eOnh/%%h \${HOME} ;/" "/tmp/cr-lab.eCd6eOnh/保存/"
`);
});

QUnit.test("quote literal paths and reject invalid form values", assert => {
    const task = reconstructTask(service);
    task.sources = [`/O'Brien "D"/`, "/-a\\b $HOME"];
    assert.true(serializeTask(task, created).endsWith(` -- "/O'Brien \\"D\\"/" "/-a\\\\b $HOME" "/dest"\n`));
    for (const invalid of [{ name: "a\nType=x" }, { name: "a\\" }, { sources: [] }, { destination: "relative" },
        { sources: ["/a\0b"] }, { recursive: false }])
        assert.throws(() => serializeTask({ ...task, ...invalid }, created));
});

QUnit.test("reject unsupported service commands without dropping arguments", assert => {
    assert.throws(() => reconstructTask({ ...service, Type: "simple" }));
    for (const ExecStartEx of [[], [command(argv), command(argv)], [["/bin/sh", argv, ["no-env-expand"]]],
        [command(argv, [])], [command(argv, ["no-env-expand", "ignore-failure"])]])
        assert.throws(() => reconstructTask({ ...service, ExecStartEx }));
    for (const args of [["other", ...argv.slice(1)], [rsync, "--checksum", ...argv.slice(1)],
        [rsync, "--recursive", ...argv.slice(1)], argv.slice(0, -1), argv.filter(arg => arg !== "--"),
        [...argv, "host:/remote"]])
        assert.throws(() => reconstructTask({ ...service, ExecStartEx: [command(args)] }));
});
