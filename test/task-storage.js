// SPDX-License-Identifier: LGPL-2.1-or-later

import { registerHooks } from "node:module";
import { resolve } from "node:path";
import QUnit from "qunit";
import { serializeTask } from "../src/tasks/tasks.ts";

const dir = "/xdg/systemd/user";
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
    spawn([program, option, , ...paths]) {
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
    return { type: path === dir ? "dir" : "reg", uid: path === policy ? 0 : 1001, mode: 0o755 };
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
            NeedDaemonReload: { v: false },
            DropInPaths: { v: files.has(policy) ? [policy] : [] },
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
        cockpit.dbus = () => ({ call, close() {} });
    });

    QUnit.test("create and discover a static service alongside an unsupported one", async assert => {
        assert.deepEqual(await storage.listTasks(), []);
        assert.false(files.has(dir));
        const saved = await storage.createTask(task);
        assert.deepEqual(saved, { ...task, id: saved.id });
        const content = serializeTask(task);
        assert.strictEqual(files.get(`${dir}/cockpit-rsync-${saved.id}.service`), content);
        const id = crypto.randomUUID();
        files.set(`${dir}/cockpit-rsync-${id}.service`, content + "RemainAfterExit=yes\n");
        files.set(`/other/cockpit-rsync-${crypto.randomUUID()}.service`, content);
        const [valid, unsupported, extra] = await storage.listTasks();
        assert.deepEqual(valid, saved);
        assert.strictEqual(unsupported.id, id);
        assert.ok(unsupported.error);
        assert.strictEqual(extra, undefined);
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
        assert.strictEqual(saved.error, "Manager unavailable");
        assert.true(files.has(`${dir}/cockpit-rsync-${saved.id}.service`));
    });

    QUnit.test("a distribution policy is accepted by content, not just filename", async assert => {
        files.set(policy, "# Fedora\n[Service]\nTimeoutStopFailureMode=abort\n");
        const saved = await storage.createTask(task);
        assert.deepEqual(saved, { ...task, id: saved.id });
        const { tag } = await storage.loadTask(saved.id);
        files.set(policy, files.get(policy) + "RemainAfterExit=yes\n");
        await assert.rejects(storage.updateTask(saved.id, tag, edited), hasProblem("unsupported-task"));
        const [unsupported] = await storage.listTasks();
        assert.strictEqual(unsupported.id, saved.id);
        assert.ok(unsupported.error);
    });

    QUnit.test("edit preserves identity and waits for the user manager to reload before verifying", async assert => {
        const saved = await storage.createTask(task);
        const path = `${dir}/cockpit-rsync-${saved.id}.service`;
        const original = await storage.loadTask(saved.id);
        assert.deepEqual(original, { task: saved, tag: tags.get(path) });
        cockpit.dbus = (name, options) => {
            assert.strictEqual(options.bus, "session");
            return {
                async call(...params) {
                    if (params[2] !== "Reload") return call(...params);
                    assert.deepEqual(params, ["/org/freedesktop/systemd1", name + ".Manager", "Reload", []]);
                    assert.strictEqual(files.get(path), serializeTask(edited));
                    await new Promise(resolve => setTimeout(resolve, 0));
                    loaded = edited;
                    return [];
                },
                close() {},
            };
        };
        const updated = await storage.updateTask(saved.id, original.tag, edited);
        assert.deepEqual(updated, { ...edited, id: saved.id });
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
        assert.strictEqual(files.get(path), serializeTask(task));
        tags.delete(path);
        await assert.rejects(storage.loadTask(id), hasProblem("unsupported-task"));
        tags.set(path, tag);
        for (const invalid of ["[Service]\n", serializeTask(task) + "RemainAfterExit=yes\n"]) {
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
                assert.strictEqual(files.get(path), problem === "not-found" ? undefined : serializeTask(task));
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
            files.set(path, serializeTask(task));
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
            assert.true(result.error.includes(failReload ? "Reload failed" : "differs"));
            assert.strictEqual(files.get(path), serializeTask(edited));
        }
    });
});
