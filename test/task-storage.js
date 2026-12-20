// SPDX-License-Identifier: LGPL-2.1-or-later

import { registerHooks } from "node:module";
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
const args = ["/usr/bin/rsync", "--recursive", "--times", "--links", "--", ...task.sources, task.destination];
const files = new Map();
const policy = "/usr/lib/systemd/user/service.d/10-timeout-abort.conf";
const cockpit = {
    user: () => ({ id: 1001 }),
    message: String,
    spawn([program, option]) {
        if (program === "systemd-path") return "/xdg\n";
        if (program === "realpath" && option === "-m") return dir + "\n";
        if (program === "realpath") return new TextEncoder().encode("/backup\0/My Photos\0/旅行\0");
        if (program === "mkdir") return files.set(dir, null);
        throw new Error(program);
    },
    file: path => ({
        read: () => new TextEncoder().encode(files.get(path)),
        replace(content, tag) {
            if (tag !== "-" || files.has(path))
                throw new Error("change-conflict");
            files.set(path, content);
        },
        close() {},
    }),
};
export default cockpit;

export function fsinfo(path, attrs, options) {
    if (options.follow !== false)
        throw new Error("Unexpected symlink traversal");
    if (!files.has(path))
        throw new Error("Missing file");
    return { type: path === dir ? "dir" : "reg", uid: path === policy ? 0 : 1001, mode: 0o755 };
}

function call(path, iface, method, [arg]) {
    if (method === "Get") return [{ v: [dir] }];
    if (method === "ListUnitFilesByPatterns") return [Array.from(files.keys(), p => [p, "static"])];
    if (method === "LoadUnit") return [arg];
    if (method !== "GetAll") throw new Error(method);
    return [arg.endsWith(".Unit")
        ? {
            Id: { v: path },
            FragmentPath: { v: `${dir}/${path}` },
            LoadState: { v: "loaded" },
            NeedDaemonReload: { v: false },
            DropInPaths: { v: files.has(policy) ? [policy] : [] },
            Description: { v: task.name },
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
        files.set(policy, files.get(policy) + "RemainAfterExit=yes\n");
        const [unsupported] = await storage.listTasks();
        assert.strictEqual(unsupported.id, saved.id);
        assert.ok(unsupported.error);
    });
});
