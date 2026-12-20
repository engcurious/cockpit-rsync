// SPDX-License-Identifier: LGPL-2.1-or-later

import { registerHooks } from "node:module";
import { resolve } from "node:path";
import QUnit from "qunit";
import { serializeTask } from "../src/tasks/tasks.ts";

const dir = "/xdg/systemd/user";
const created = "2024-02-29T01:13:42Z";
let hostTime;
let mode;
let overrides;
let activeState;
const task = {
    name: "Photos 100%",
    sources: ["/My Photos/", "/旅行"],
    destination: "/backup/",
    recursive: true,
    times: true,
    perms: false,
    links: true,
};
const edited = {
    ...task,
    name: "New 100% backup",
    sources: ["/旅行/", "/My Photos"],
    destination: "/new",
    times: false,
    perms: true,
    links: false,
};
const hasProblem = problem => error => error.problem === problem;
let loaded;
const files = new Map();
const tags = new Map();
const policy = "/usr/lib/systemd/user/service.d/10-timeout-abort.conf";
const cockpit = {
    user: () => ({ id: 1001 }),
    message: String,
    gettext: String,
    format: (text, ...args) => text.replace(/\$(\d)/g, (_, i) => args[i]),
    spawn([program, option, , ...paths]) {
        if (program === "date" && option === "-u") return hostTime + "\n";
        if (program === "systemd-path") return "/xdg\n";
        if (program === "realpath" && option === "-m") return dir + "\n";
        if (program === "realpath") return new TextEncoder().encode(paths.map(p => resolve(p)).join("\0") + "\0");
        if (program === "mkdir") return files.set(dir, null);
        throw new Error(program);
    },
    file: path => ({
        // Cockpit's deferred passes the file tag as a second argument.
        read: () => ({
            then: callback => Promise.resolve(callback(new TextEncoder().encode(files.get(path)), tags.get(path))),
        }),
        replace(content, tag) {
            if (tag !== "-" && !files.has(path))
                throw Object.assign(new Error("Missing file"), { problem: "not-found" });
            if (tag !== (files.has(path) ? tags.get(path) : "-"))
                throw Object.assign(new Error("Conflict"), { problem: "change-conflict" });
            files.set(path, content);
            tags.set(path, crypto.randomUUID());
        },
        close() {},
    }),
};
export default cockpit;

export function fsinfo(path, attrs, options) {
    if (options.follow !== false)
        throw new Error("Unexpected symlink traversal");
    if (!files.has(path))
        throw Object.assign(new Error("Missing file"), { problem: "not-found" });
    return { type: path === dir ? "dir" : "reg", uid: path === policy ? 0 : 1001, mode: path === dir ? 0o755 : mode };
}

function call(path, iface, method, [arg]) {
    if (method === "Get") return [{ v: [dir] }];
    if (method === "ListUnitFilesByPatterns") return [Array.from(files.keys(), p => [p, "static"])];
    if (method === "LoadUnit") return [arg];
    if (method !== "GetAll") throw new Error(method);
    const args = ["/usr/bin/rsync", "--recursive", ...(loaded === task ? ["--times", "--links"] : ["--perms"]),
        "--", ...loaded.sources, loaded.destination];
    return [arg.endsWith(".Unit")
        ? {
            Id: { v: path },
            FragmentPath: { v: `${dir}/${path}` },
            LoadState: { v: "loaded" },
            ActiveState: { v: activeState },
            NeedDaemonReload: { v: false },
            DropInPaths: { v: files.has(policy) ? [policy] : overrides },
            Description: { v: loaded.name },
        }
        : { Type: { v: "oneshot" }, ExecStartEx: { v: [[args[0], args, ["no-env-expand"], 0, 0, 0, 0, 0, 0, 0]] } }];
}

QUnit.module("task storage", hooks => {
    let storage;
    hooks.before(async () => {
        // Resolve the browser-only Cockpit imports to the fixtures above for this import only.
        const hook = registerHooks({
            resolve(specifier, context, next) {
                if (specifier === "cockpit" || specifier === "cockpit/fsinfo")
                    return { shortCircuit: true, url: import.meta.url };
                return next(specifier === "./tasks.js" ? "./tasks.ts" : specifier, context);
            },
        });
        try {
            storage = await import("../src/tasks/task-storage.ts");
        } finally {
            hook.deregister();
        }
    });
    hooks.beforeEach(() => {
        files.clear();
        tags.clear();
        loaded = task;
        hostTime = created;
        mode = 0o644;
        overrides = [];
        activeState = "inactive";
        cockpit.dbus = () => ({ call, close() {} });
    });

    QUnit.test("create and discover a static service alongside an unsupported one", async assert => {
        assert.deepEqual(await storage.listTasks(), []);
        assert.false(files.has(dir));
        const saved = await storage.createTask(task);
        assert.deepEqual(saved, { ...task, id: saved.id, created });
        const content = serializeTask(task, created);
        assert.strictEqual(files.get(`${dir}/cockpit-rsync-${saved.id}.service`), content);
        const id = crypto.randomUUID();
        files.set(`${dir}/cockpit-rsync-${id}.service`, content + "RemainAfterExit=yes\n");
        files.set(`/other/cockpit-rsync-${crypto.randomUUID()}.service`, content);
        const verified = [];
        const [valid, unsupported, extra] = await storage.listTasks(snapshot => verified.push(snapshot.task.id));
        assert.deepEqual(verified, [saved.id]);
        assert.deepEqual(valid, saved);
        assert.strictEqual(unsupported.id, id);
        assert.strictEqual(unsupported.severity, "warning");
        assert.strictEqual(unsupported.name, task.name);
        assert.notOk("sources" in unsupported);
        assert.strictEqual(extra, undefined);
    });

    QUnit.test("bad headers stay visible without loading or interpreting the service", async assert => {
        files.set(dir, null);
        const marker = "# Managed by cockpit-rsync. Format: ";
        const headers = [marker + "1", marker + "3", "[Unit]", marker + "x", marker + "2",
            marker + "2\n# Created: 2023-02-29T01:13:42Z"];
        const ids = headers.map(() => crypto.randomUUID());
        headers.forEach((header, i) => files.set(`${dir}/cockpit-rsync-${ids[i]}.service`, header + "\n[Unit]\nDescription=Ignored\n"));
        cockpit.dbus = () => ({
            call(...params) {
                assert.notStrictEqual(params[2], "LoadUnit");
                return call(...params);
            },
            close() {},
        });
        const list = await storage.listTasks();
        assert.deepEqual(list.map(t => t.id), ids);
        assert.deepEqual(list.map(t => t.severity), ["warning", "warning", "danger", "danger", "danger", "danger"]);
        assert.true(list[0].error.includes("format 1"));
        assert.true(list.every(t => !t.name && !t.sources && !t.created));
    });

    QUnit.test("overrides are warnings, unsafe permissions are errors, neither permits edits", async assert => {
        const { id } = await storage.createTask(task);
        const { tag } = await storage.loadTask(id);
        overrides = ["/etc/systemd/user/service.d/custom.conf"];
        for (const severity of ["warning", "danger"]) {
            const [entry] = await storage.listTasks();
            assert.strictEqual(entry.severity, severity);
            await assert.rejects(storage.updateTask(id, tag, edited), hasProblem("unsupported-task"));
            assert.strictEqual(files.get(`${dir}/cockpit-rsync-${id}.service`), serializeTask(task, created));
            mode = 0o666;
        }
    });

    QUnit.test("discovery failure rejects; failed verification preserves the published identity", async assert => {
        cockpit.dbus = () => ({
            call: (...params) => {
                if (params[2] === "Get") return call(...params);
                throw new Error("Manager unavailable");
            },
            close() {},
        });
        await assert.rejects(storage.listTasks(), /Manager unavailable/);
        const saved = await storage.createTask(task);
        assert.strictEqual(saved.severity, "danger");
        assert.notEqual(saved.error, "Manager unavailable");
        assert.true(files.has(`${dir}/cockpit-rsync-${saved.id}.service`));
    });

    QUnit.test("a distribution policy is accepted by content, not just filename", async assert => {
        files.set(policy, "# Fedora\n[Service]\nTimeoutStopFailureMode=abort\n");
        const saved = await storage.createTask(task);
        assert.deepEqual(saved, { ...task, id: saved.id, created });
        const { tag } = await storage.loadTask(saved.id);
        files.set(policy, files.get(policy) + "RemainAfterExit=yes\n");
        await assert.rejects(storage.updateTask(saved.id, tag, edited), hasProblem("unsupported-task"));
        const [unsupported] = await storage.listTasks();
        assert.strictEqual(unsupported.id, saved.id);
        assert.strictEqual(unsupported.severity, "warning");
    });

    QUnit.test("run rechecks the displayed service and directories without rewriting", async assert => {
        const saved = await storage.createTask(task);
        const path = `${dir}/cockpit-rsync-${saved.id}.service`;
        const tag = tags.get(path);
        await storage.verifyStart(cockpit.dbus(), saved);
        assert.equal(tags.get(path), tag);
        await assert.rejects(storage.verifyStart(cockpit.dbus(), { ...saved, destination: "/旅行/nested" }), hasProblem("invalid-task"));
        overrides = ["/unverified.conf"];
        await assert.rejects(storage.verifyStart(cockpit.dbus(), saved), hasProblem("unsupported-task"));
        overrides = [];
        loaded = edited;
        files.set(path, serializeTask(edited, created));
        await assert.rejects(storage.verifyStart(cockpit.dbus(), saved), hasProblem("change-conflict"));
    });

    QUnit.test("external execution blocks opening, saving an open edit and starting again", async assert => {
        const saved = await storage.createTask(task);
        const { tag } = await storage.loadTask(saved.id);
        for (activeState of ["activating", "deactivating"]) {
            await assert.rejects(storage.loadTask(saved.id), hasProblem("task-busy"));
            await assert.rejects(storage.updateTask(saved.id, tag, edited), hasProblem("task-busy"));
            await assert.rejects(storage.verifyStart(cockpit.dbus(), saved), hasProblem("task-busy"));
        }
        assert.equal(files.get(`${dir}/cockpit-rsync-${saved.id}.service`), serializeTask(task, created));
    });

    QUnit.test("edit preserves identity and waits for the user manager to reload before verifying", async assert => {
        const saved = await storage.createTask(task);
        const path = `${dir}/cockpit-rsync-${saved.id}.service`;
        const original = await storage.loadTask(saved.id);
        hostTime = "2026-12-20T11:00:00Z";
        assert.deepEqual(original, { task: saved, tag: tags.get(path) });
        cockpit.dbus = (name, options) => {
            assert.strictEqual(options.bus, "session");
            return {
                async call(...params) {
                    if (params[2] !== "Reload") return call(...params);
                    assert.deepEqual(params, ["/org/freedesktop/systemd1", name + ".Manager", "Reload", []]);
                    assert.strictEqual(files.get(path), serializeTask(edited, created));
                    await new Promise(resolve => setTimeout(resolve, 0));
                    loaded = edited;
                    return [];
                },
                close() {},
            };
        };
        const updated = await storage.updateTask(saved.id, original.tag, { ...edited, created: hostTime });
        assert.deepEqual(updated, { ...edited, id: saved.id, created });
        assert.deepEqual(await storage.listTasks(), [updated]);
        assert.notStrictEqual((await storage.loadTask(saved.id)).tag, original.tag);
        await assert.rejects(storage.updateTask(saved.id, original.tag, task), hasProblem("change-conflict"));
    });

    QUnit.test("reject invalid inputs, unsupported definitions and missing tasks before writing", async assert => {
        const { id } = await storage.createTask(task);
        const path = `${dir}/cockpit-rsync-${id}.service`;
        const { tag } = await storage.loadTask(id);
        for (const bad of ["", undefined, "../other", id + "/extra"]) {
            await assert.rejects(storage.loadTask(bad), hasProblem("invalid-task"));
            await assert.rejects(storage.updateTask(bad, tag, edited), hasProblem("invalid-task"));
        }
        for (const bad of [undefined, null, "", " ", "-", 123])
            await assert.rejects(storage.updateTask(id, bad, edited), hasProblem("invalid-task"));
        for (const bad of [{ name: "" }, { recursive: false }, { destination: "/旅行/sub" }])
            await assert.rejects(storage.updateTask(id, tag, { ...edited, ...bad }), hasProblem("invalid-task"));
        const content = serializeTask(task, created);
        assert.strictEqual(files.get(path), content);
        tags.delete(path);
        await assert.rejects(storage.loadTask(id), hasProblem("unsupported-task"));
        tags.set(path, tag);
        for (const invalid of ["[Service]\n", content + "RemainAfterExit=yes\n",
            content.replace(`# Created: ${created}\n`, ""), content.replace(created, "2023-02-29T01:13:42Z"),
            content.replace(created, "2024-02-29T25:00:00Z"), content.replace(created, "2024-02-29T01:13:42+00:00")]) {
            files.set(path, invalid);
            await assert.rejects(storage.loadTask(id), hasProblem("unsupported-task"));
            await assert.rejects(storage.updateTask(id, tag, edited), hasProblem("unsupported-task"));
            assert.strictEqual(files.get(path), invalid);
        }
        files.delete(path);
        await assert.rejects(storage.loadTask(id), hasProblem("not-found"));
        await assert.rejects(storage.updateTask(id, tag, edited), hasProblem("not-found"));
        assert.false(files.has(path));
    });

    QUnit.test("replacement uses the original tag once even when the file changes during save", async assert => {
        const { id } = await storage.createTask(task);
        const { tag } = await storage.loadTask(id);
        const open = cockpit.file;
        try {
            for (const problem of ["access-denied", "change-conflict", "not-found"]) {
                const path = `${dir}/cockpit-rsync-${id}.service`;
                tags.set(path, tag);
                let attempts = 0;
                cockpit.file = name => ({
                    ...open(name),
                    replace(content, expected) {
                        assert.strictEqual(expected, tag);
                        attempts++;
                        if (problem === "access-denied")
                            throw Object.assign(new Error("Denied"), { problem });
                        if (problem === "not-found") files.delete(path);
                        else tags.set(path, "external");
                        return open(name).replace(content, expected);
                    },
                });
                await assert.rejects(storage.updateTask(id, tag, edited), hasProblem(problem));
                assert.strictEqual(attempts, 1);
                assert.strictEqual(files.get(path), problem === "not-found" ? undefined : serializeTask(task, created));
            }
        } finally {
            cockpit.file = open;
        }
    });

    QUnit.test("reload and post-reload verification failures report an already published edit", async assert => {
        const { id } = await storage.createTask(task);
        const path = `${dir}/cockpit-rsync-${id}.service`;
        const { tag } = await storage.loadTask(id);
        for (const failReload of [true, false]) {
            files.set(path, serializeTask(task, created));
            tags.set(path, tag);
            cockpit.dbus = () => ({
                call(...params) {
                    if (params[2] !== "Reload") return call(...params);
                    if (failReload) throw new Error("Reload failed");
                    return []; // Manager still reports the original configuration.
                },
                close() {},
            });
            const result = await storage.updateTask(id, tag, edited);
            assert.strictEqual(result.id, id);
            assert.strictEqual(result.severity, failReload ? "danger" : "warning");
            assert.strictEqual(files.get(path), serializeTask(edited, created));
        }
    });
});
