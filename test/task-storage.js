// SPDX-License-Identifier: LGPL-2.1-or-later

import { registerHooks } from "node:module";
import { resolve } from "node:path";
import QUnit from "qunit";
import { monitorTasks } from "../src/tasks/task-execution.ts";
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
const metadata = new Map();
const policy = "/usr/lib/systemd/user/service.d/10-timeout-abort.conf";
const cockpit = {
    user: () => ({ id: 1001 }),
    message: String,
    gettext: String,
    language: "en",
    ngettext: (one, many, n) => n === 1 ? one : many,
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
            if (content === null) {
                files.delete(path);
                tags.delete(path);
                return "-";
            }
            files.set(path, content);
            tags.set(path, crypto.randomUUID());
            return tags.get(path);
        },
        close() {},
    }),
};
export default cockpit;

export async function fsinfo(path, attrs, options) {
    if (options.follow !== false)
        throw new Error("Unexpected symlink traversal");
    if (metadata.get(path) instanceof Error)
        throw metadata.get(path);
    if (!files.has(path))
        throw Object.assign(new Error("Missing file"), { problem: "not-found" });
    return {
        type: path === dir ? "dir" : "reg",
        uid: path === policy ? 0 : 1001,
        mode: path === dir ? 0o755 : mode,
        tag: tags.get(path),
        ...metadata.get(path)
    };
}

function call(path, iface, method, [arg]) {
    if (method === "Get") return [{ v: [dir] }];
    if (method === "ListUnitFilesByPatterns") return [Array.from(files.keys(), p => [p, "static"])];
    if (method === "LoadUnit") return [arg];
    if (method !== "GetAll") throw new Error(method);
    const args = ["/usr/bin/rsync", "--recursive", ...(loaded.times ? ["--times", "--links"] : ["--perms"]),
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
    let storage, serializeTimer;
    hooks.before(async () => {
        // Resolve the browser-only Cockpit imports to the fixtures above for this import only.
        const hook = registerHooks({
            resolve(specifier, context, next) {
                if (specifier === "cockpit" || specifier === "cockpit/fsinfo")
                    return { shortCircuit: true, url: import.meta.url };
                if (specifier === "timeformat") return next("../../pkg/lib/timeformat.ts", context);
                if (specifier === "./task-execution.js") return next("./task-execution.ts", context);
                if (specifier === "./task-storage.js") return next("./task-storage.ts", context);
                if (specifier === "./timer-lifecycle.js") return next("./timer-lifecycle.ts", context);
                if (specifier === "./timers.js") return next("./timers.ts", context);
                return next(specifier === "./tasks.js" ? "./tasks.ts" : specifier, context);
            },
        });
        try {
            storage = {
                ...await import("../src/tasks/task-storage.ts"),
                ...await import("../src/tasks/timer-lifecycle.ts"),
                ...await import("../src/tasks/task-save.ts"),
                ...await import("../src/tasks/schedule-format.ts"),
                ...await import("../src/tasks/task-time.ts")
            };
            ({ serializeTimer } = await import("../src/tasks/timers.ts"));
        } finally {
            hook.deregister();
        }
    });
    hooks.beforeEach(() => {
        files.clear();
        tags.clear();
        metadata.clear();
        loaded = task;
        hostTime = created;
        mode = 0o644;
        overrides = [];
        activeState = "inactive";
        cockpit.dbus = () => ({ call, close() {} });
    });

    QUnit.test("server timestamps follow the zone at each instant, including both sides of DST", async assert => {
        let closed = false;
        const name = "org.freedesktop.timedate1";
        cockpit.dbus = (service, options) => {
            assert.strictEqual(service, name);
            assert.deepEqual(options, { bus: "system" });
            return {
                async call(...args) {
                    assert.deepEqual(args, ["/org/freedesktop/timedate1", "org.freedesktop.DBus.Properties", "Get", [name, "Timezone"]]);
                    return [{ v: "America/New_York" }];
                },
                close() { closed = true },
            };
        };
        const { zone, timestamp } = await storage.readServerTime();
        assert.true(closed);
        assert.strictEqual(storage.scheduleZone(zone), "All times use the server’s time zone (America/New_York).");
        const format = instant => timestamp.format(new Date(instant));
        assert.true(format("2026-01-01T01:30Z").includes("Dec 31, 2025"));
        assert.true(format("2026-03-08T06:59Z").includes("1:59 AM"));
        assert.true(format("2026-03-08T07:00Z").includes("3:00 AM"));
        assert.notStrictEqual(format("2026-11-01T05:30Z"), format("2026-11-01T06:30Z"));
    });

    QUnit.test("missing, denied or unrecognized server zones fall back to explicit UTC", async assert => {
        for (const value of [null, "", "Invalid/Zone"]) {
            let closed = false;
            cockpit.dbus = () => ({
                async call() {
                    if (value === null)
                        throw new Error("Access denied");
                    return [{ v: value }];
                },
                close() { closed = true },
            });
            const { zone, timestamp } = await storage.readServerTime();
            assert.true(closed);
            assert.strictEqual(zone, null);
            assert.strictEqual(timestamp.resolvedOptions().timeZone, "UTC");
            assert.true(storage.scheduleZone(zone).includes("unavailable"));
        }
    });

    QUnit.test("wall-clock readings use Cockpit's locale without changing the timer", assert => {
        const service = "cockpit-rsync-5d9ad1ff-e5e5-48f6-8da8-162825f30596.service";
        const times = ["00:00", "00:45", "02:30", "12:00", "21:30"];
        const rules = times.map(time => ({ frequency: "daily", time }));
        const original = serializeTimer(service, task.name, rules, true);
        const language = cockpit.language;
        try {
            cockpit.language = "en_US";
            assert.deepEqual(rules.map(rule => storage.displayScheduleTime(rule.time)), ["12:00 AM", "12:45 AM", "2:30 AM", "12:00 PM", "9:30 PM"]);
            cockpit.language = "de_DE";
            assert.deepEqual(rules.map(rule => storage.displayScheduleTime(rule.time)), times);
            assert.strictEqual(storage.describeSchedule({ frequency: "daily", time: "25:00" }), undefined);
            assert.deepEqual(serializeTimer(service, task.name, rules, true), original);
        } finally {
            cockpit.language = language;
        }
    });

    for (const rules of [[], [{ frequency: "daily", time: "02:00" }]]) {
        const kind = rules.length ? "scheduled" : "manual";
        QUnit.test(`${kind} create cannot submit a second service after a lost reply while offline`, async assert => {
            const open = cockpit.file;
            const connect = cockpit.dbus;
            let published;
            cockpit.file = path => ({
                ...open(path),
                replace(content, tag) {
                    open(path).replace(content, tag);
                    published = path;
                    cockpit.file = open;
                    cockpit.dbus = () => { throw new Error("Offline") };
                    throw Object.assign(new Error("Reply lost"), { problem: "disconnected" });
                },
            });
            let result;
            try {
                result = await storage.saveTaskForm(task, rules);
            } catch {
                // A rejected save leaves Create available. Simulate clicking it after reconnect.
                cockpit.dbus = connect;
                result = await storage.saveTaskForm(task, rules);
            } finally {
                cockpit.dbus = connect;
                cockpit.file = open;
            }
            assert.deepEqual([...files.keys()].filter(path => path.endsWith(".service")), [published]);
            assert.strictEqual(published, `${dir}/cockpit-rsync-${result.id}.service`);
            assert.ok(result.title, "The form shows a partial-save alert and hides Create");
            assert.notOk(result.retry, "No retry against an unverified service");
            assert.false([...files.keys()].some(path => path.endsWith(".timer")));
        });
    }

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

    QUnit.module("timer files", hooks => {
        const daily = { frequency: "daily", time: "02:00" };
        const weekly = { frequency: "weekly", weekdays: ["Mon", "Tue"], time: "21:00" };
        const open = cockpit.file;
        let units, id, path, service, savedTask;

        hooks.beforeEach(async () => {
            savedTask = await storage.createTask(task);
            id = savedTask.id;
            service = `${dir}/cockpit-rsync-${id}.service`;
            path = service.replace(/\.service$/, ".timer");
            units = await storage.taskStorage(cockpit.dbus());
            units.bus.call = () => { throw new Error("Unexpected systemd call") };
        });

        hooks.afterEach(assert => {
            cockpit.file = open;
            assert.strictEqual(files.get(service), serializeTask(task, created), "Service remains intact");
        });

        QUnit.test("manual task, mixed schedules, compatibility update and removal", async assert => {
            assert.strictEqual(await storage.loadTimer(units, id), null);
            assert.deepEqual((await storage.loadTask(id)).task, { ...task, id, created });
            const rules = [daily, weekly];
            const saved = await storage.createTimer(units, savedTask, rules, true);
            assert.deepEqual(saved, { taskName: task.name, rules, deferReactivation: true, tag: tags.get(path) });
            assert.true(files.get(path).includes("DeferReactivation=true"));
            assert.deepEqual(await storage.loadTimer(units, id), saved);
            const updated = await storage.updateTimer(units, savedTask, saved.tag, [weekly], false);
            assert.notStrictEqual(updated.tag, saved.tag);
            assert.false(files.get(path).includes("DeferReactivation"));
            assert.deepEqual(updated, { taskName: task.name, rules: [weekly], deferReactivation: false, tag: tags.get(path) });
            assert.deepEqual(await storage.loadTimer(units, id), updated);
            await storage.removeTimer(units, id, updated.tag);
            assert.false(files.has(path));
            await storage.removeTimer(units, id, updated.tag);
            assert.strictEqual(await storage.loadTimer(units, id), null);
        });

        QUnit.test("invalid names, schedules and tags never publish a timer", async assert => {
            const invalid = hasProblem("invalid-task");
            for (const name of [id + ".timer", "../" + id, service]) {
                await assert.rejects(storage.loadTimer(units, name), invalid);
                await assert.rejects(storage.createTimer(units, { ...savedTask, id: name }, [daily], true), invalid);
            }
            for (const rules of [[], [daily, daily], [{ ...daily, time: "24:00" }]])
                await assert.rejects(storage.createTimer(units, savedTask, rules, true), invalid);
            await assert.rejects(storage.createTimer(units, { id, name: "旅".repeat(350000) }, [daily], true), invalid);
            await assert.rejects(storage.updateTimer(units, savedTask, "-", [daily], false), invalid);
            await assert.rejects(storage.removeTimer(units, id, "-"), invalid);
            await assert.rejects(storage.updateTimer(units, savedTask, "old", [daily], false), hasProblem("not-found"));
            assert.false(files.has(path));
        });

        QUnit.test("unmanaged content and unsafe files cannot be loaded, replaced or removed", async assert => {
            const { tag } = await storage.createTimer(units, savedTask, [daily], false);
            const original = files.get(path);
            async function refused(expected) {
                const before = files.get(path);
                await assert.rejects(storage.loadTimer(units, id), expected);
                await assert.rejects(storage.updateTimer(units, savedTask, tag, [weekly], true), expected);
                await assert.rejects(storage.removeTimer(units, id, tag), expected);
                await assert.rejects(storage.createTimer(units, savedTask, [weekly], true));
                assert.strictEqual(files.get(path), before);
                assert.strictEqual(tags.get(path), tag);
            }
            for (const content of ["", "[Timer]\n", original + "Unit=other.service\n"]) {
                files.set(path, content);
                await refused(hasProblem("unsupported-task"));
            }
            files.set(path, original);
            for (const attrs of [{ type: "lnk" }, { type: "dir" }, { type: "fifo" }, { uid: 0 }, { mode: 0o666 }]) {
                metadata.set(path, attrs);
                await refused(/unsafe/);
            }
            metadata.clear();
            metadata.set(dir, { type: "lnk" });
            await refused(/unsafe/);
        });

        QUnit.test("creation conflicts and stale edits preserve the current timer", async assert => {
            const { tag } = await storage.createTimer(units, savedTask, [daily], false);
            const conflict = hasProblem("change-conflict");
            await assert.rejects(storage.createTimer(units, savedTask, [weekly], true), conflict);
            const updated = await storage.updateTimer(units, savedTask, tag, [weekly], true);
            await assert.rejects(storage.updateTimer(units, savedTask, tag, [daily], false), conflict);
            await assert.rejects(storage.removeTimer(units, id, tag), conflict);
            await assert.rejects(storage.updateTimer(units, savedTask, updated.tag, [], false), hasProblem("invalid-task"));
            assert.deepEqual(await storage.loadTimer(units, id), updated);
        });

        QUnit.test("a changed or missing read tag cannot authenticate a timer", async assert => {
            const { tag } = await storage.createTimer(units, savedTask, [daily], false);
            metadata.set(path, { tag });
            tags.set(path, "changed-during-read");
            const conflict = hasProblem("change-conflict");
            await assert.rejects(storage.loadTimer(units, id), conflict);
            await assert.rejects(storage.updateTimer(units, savedTask, tag, [weekly], true), conflict);
            await assert.rejects(storage.removeTimer(units, id, tag), conflict);
            assert.strictEqual(tags.get(path), "changed-during-read");
            metadata.clear();
            tags.delete(path);
            await assert.rejects(storage.loadTimer(units, id), hasProblem("unsupported-task"));
        });

        QUnit.test("conditional replace protects creation, editing and deletion after lookup", async assert => {
            const { tag } = await storage.createTimer(units, savedTask, [daily], false);
            const original = files.get(path);
            cockpit.file = name => ({
                ...open(name),
                replace(content, expected) {
                    files.set(name, "external");
                    tags.set(name, "external");
                    return open(name).replace(content, expected);
                },
            });
            const conflict = hasProblem("change-conflict");
            await assert.rejects(storage.updateTimer(units, savedTask, tag, [weekly], true), conflict);
            assert.strictEqual(files.get(path), "external");
            files.set(path, original);
            tags.set(path, tag);
            await assert.rejects(storage.removeTimer(units, id, tag), conflict);
            assert.strictEqual(files.get(path), "external");
            files.delete(path);
            tags.delete(path);
            await assert.rejects(storage.createTimer(units, savedTask, [weekly], true), conflict);
            assert.strictEqual(files.get(path), "external");
        });

        QUnit.test("permission failures propagate and failed verification never retries", async assert => {
            const denied = () => { throw Object.assign(new Error("Denied"), { problem: "access-denied" }) };
            cockpit.file = name => ({ ...open(name), replace: denied });
            await assert.rejects(storage.createTimer(units, savedTask, [daily], false), hasProblem("access-denied"));
            assert.false(files.has(path));
            let writes = 0;
            cockpit.file = name => ({
                ...open(name),
                replace(content, tag) {
                    writes++;
                    return open(name).replace(content.replace("02:00", "03:00"), tag);
                },
            });
            await assert.rejects(storage.createTimer(units, savedTask, [daily], false), hasProblem("timer-unverified"));
            assert.strictEqual(writes, 1);
            assert.true(files.get(path).includes("03:00"));
            cockpit.file = name => ({ ...open(name), read: denied });
            await assert.rejects(storage.loadTimer(units, id), hasProblem("access-denied"));
            await assert.rejects(storage.removeTimer(units, id, tags.get(path)), hasProblem("access-denied"));
            assert.true(files.has(path));
        });
    });

    QUnit.module("read-only timer inspection", hooks => {
        const systemd = "org.freedesktop.systemd1";
        const root = "/org/freedesktop/systemd1";
        const object = root + "/unit/fixture";
        const id = crypto.randomUUID();
        const service = `cockpit-rsync-${id}.service`;
        const name = `cockpit-rsync-${id}.timer`;
        const path = dir + "/" + name;
        const open = cockpit.file;
        const daily = { frequency: "daily", time: "02:00" };
        const week = { frequency: "weekly", weekdays: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], time: "02:00" };
        const dailyEntry = ["OnCalendar", "*-*-* 02:00:00", 0];
        const unsupported = hasProblem("unsupported-task");
        const dbusError = name => Object.assign(new Error(name), { name });
        let units, unit, timer, calls, failure, probe;
        const inspect = () => storage.inspectTimer(units, id);

        function fixture(rules = [daily], defer = false) {
            files.set(path, serializeTimer(service, task.name, rules, defer).content);
            tags.set(path, "original");
        }

        hooks.beforeEach(async assert => {
            files.set(dir, null);
            fixture();
            unit = {
                Id: name,
                Description: task.name,
                LoadState: "loaded",
                FragmentPath: path,
                DropInPaths: [],
                NeedDaemonReload: false,
                ActiveState: "active",
                SubState: "waiting",
                UnitFileState: "enabled",
            };
            timer = {
                Unit: service,
                TimersCalendar: [dailyEntry],
                TimersMonotonic: [],
                Persistent: true,
                OnClockChange: false,
                OnTimezoneChange: false,
                DeferReactivation: false,
                NextElapseUSecRealtime: 1800000000000000,
                LastTriggerUSec: 1799900000000000,
            };
            calls = [];
            failure = undefined;
            probe = dbusError("org.freedesktop.DBus.Error.UnknownProperty");
            units = await storage.taskStorage(cockpit.dbus(systemd, { bus: "session" }));
            cockpit.dbus = () => assert.ok(false, "Unexpected second connection");
            cockpit.file = file => {
                assert.strictEqual(file, path);
                return { ...open(file), replace: () => assert.ok(false, "Unexpected file write") };
            };
            units.bus.call = async (target, iface, method, args) => {
                calls.push(method);
                if (method === "LoadUnit") {
                    assert.deepEqual([target, iface, args], [root, systemd + ".Manager", [name]]);
                    if (failure) throw failure;
                    return [object];
                }
                assert.deepEqual([target, iface], [object, "org.freedesktop.DBus.Properties"]);
                if (method === "Get") {
                    assert.strictEqual(args[0], systemd + ".Timer");
                    assert.false(args[1] in timer, "Only probe properties omitted by GetAll");
                    calls.push(args[1]);
                    if (probe instanceof Error) throw probe;
                    return [{ v: probe }];
                }
                assert.strictEqual(method, "GetAll", "Only property reads allowed");
                assert.true([systemd + ".Unit", systemd + ".Timer"].includes(args[0]));
                const values = args[0] === systemd + ".Unit" ? unit : timer;
                return [Object.fromEntries(Object.entries(values).map(([key, v]) => [key, { v }]))];
            };
        });
        hooks.afterEach(() => { cockpit.file = open });

        QUnit.test("listing shares the monitor bus, reads only verified tasks and isolates timer errors", async assert => {
            const ids = [id, crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
            const services = ids.map(key => `cockpit-rsync-${key}.service`);
            for (const [i, filename] of services.entries())
                files.set(dir + "/" + filename, i === 3 ? "unsupported" : serializeTask(task, created));
            const inspectCall = units.bus.call;
            const inspected = [];
            const methods = [];
            const listeners = new Set();
            const events = new EventTarget();
            const bus = units.bus;
            bus.addEventListener = events.addEventListener.bind(events);
            bus.removeEventListener = events.removeEventListener.bind(events);
            bus.subscribe = ({ member }) => {
                assert.false(listeners.has(member), "Only one subscription for " + member);
                listeners.add(member);
                return { remove: () => listeners.delete(member) };
            };
            bus.call = async (target, iface, method, args) => {
                methods.push(method);
                if (method === "Subscribe") return [];
                if (method === "LoadUnit" && args[0].endsWith(".timer")) {
                    inspected.push(args[0]);
                    if (args[0].includes(ids[1])) throw dbusError(systemd + ".NoSuchUnit");
                    if (args[0].includes(ids[2])) throw dbusError("org.freedesktop.DBus.Error.AccessDenied");
                    return inspectCall(target, iface, method, args);
                }
                if (target === object) return inspectCall(target, iface, method, args);
                return call(target, iface, method, args);
            };
            cockpit.file = file => ({ ...open(file), replace: () => assert.ok(false, "Unexpected write") });
            const states = {};
            const schedules = {};
            const monitor = monitorTasks(bus, (key, state) => { states[key] = state }, {
                inspect: key => storage.inspectTimer(units, key),
                update: (key, value) => { schedules[key] = storage.scheduleSummary(value).label },
            });
            try {
                await monitor.ready;
                const list = await storage.listTasks(monitor.verified, units);
                assert.deepEqual(list.map(entry => entry.id), ids);
                assert.ok(list[3].error);
                assert.deepEqual(schedules, { [id]: "Daily", [ids[1]]: "Manual", [ids[2]]: "Unavailable" });
                assert.deepEqual(Object.values(states), ["idle", "idle", "idle"]);
                assert.deepEqual(inspected.sort(), services.slice(0, 3).map(file => file.replace(".service", ".timer"))
                        .sort());
                assert.true(methods.every(method => ["Subscribe", "ListUnitFilesByPatterns", "LoadUnit", "GetAll"].includes(method)));
                assert.strictEqual(methods.filter(method => method === "Subscribe").length, 1);
            } finally {
                monitor.close();
            }
            assert.strictEqual(listeners.size, 0);
        });

        QUnit.test("manual and failed inspections are distinct and have no deadline", async assert => {
            files.delete(path);
            failure = dbusError(systemd + ".NoSuchUnit");
            assert.deepEqual(storage.scheduleSummary(await inspect()), { label: "Manual" });
            failure = dbusError("org.freedesktop.DBus.Error.AccessDenied");
            const unverified = await inspect().catch(() => undefined);
            assert.deepEqual(storage.scheduleSummary(unverified), { label: "Unavailable", severity: "warning" });
        });

        for (const [rule, label, description] of [
            [{ frequency: "hourly", minute: 0 }, "Hourly", "Every hour, on the hour."],
            [{ frequency: "hourly", minute: 1 }, "Hourly", "Every hour, 1 minute past the hour."],
            [daily, "Daily", "Every day at 2:00 AM."],
            [{ frequency: "weekly", weekdays: ["Mon", "Tue"], time: "21:00" }, "Weekly", "Every Monday and Tuesday at 9:00 PM."],
            [{ frequency: "monthly", day: 31, time: "07:05" }, "Monthly", "On day 31 of every month at 7:05 AM."],
        ]) {
            QUnit.test("schedule column and expanded description: " + description, async assert => {
                const snapshot = await inspect();
                const summary = storage.scheduleSummary({ ...snapshot, rules: [rule] });
                assert.strictEqual(summary.label, label);
                assert.strictEqual(summary.next.getTime(), timer.NextElapseUSecRealtime / 1000);
                assert.strictEqual(storage.describeSchedule(rule), description);
            });
        }

        QUnit.test("multiple rules retain independent days and times in file order", async assert => {
            const rules = [
                { frequency: "weekly", weekdays: ["Mon", "Tue"], time: "21:00" },
                { frequency: "weekly", weekdays: ["Sat", "Sun"], time: "11:00" },
                daily,
            ];
            fixture(rules);
            timer.TimersCalendar = [dailyEntry, ["OnCalendar", "Sat,Sun *-*-* 11:00:00", 0], ["OnCalendar", "Mon,Tue *-*-* 21:00:00", 0]];
            const snapshot = await inspect();
            assert.strictEqual(storage.scheduleSummary(snapshot).label, "3 schedules");
            assert.deepEqual(snapshot.rules.map(storage.describeSchedule), [
                "Every Monday and Tuesday at 9:00 PM.", "Every Saturday and Sunday at 11:00 AM.", "Every day at 2:00 AM.",
            ]);
        });

        for (const [enabled, active, sub, label, next] of [
            ["enabled", "active", "waiting", "Daily", true],
            ["enabled", "inactive", "dead", "Inactive", false],
            ["disabled", "inactive", "dead", "Disabled", false],
            ["disabled", "active", "waiting", "Disabled (active)", true],
            ["enabled", "failed", "failed", "Failed", false],
            ["enabled", "active", "elapsed", "Elapsed", false],
            ["masked", "active", "waiting", "Unavailable", false],
            ["enabled", "activating", "start", "Unavailable", false],
        ]) {
            QUnit.test(`timer display for ${enabled} ${active}/${sub}`, async assert => {
                Object.assign(unit, { UnitFileState: enabled, ActiveState: active, SubState: sub });
                const snapshot = await inspect();
                const summary = storage.scheduleSummary(snapshot);
                assert.strictEqual(summary.label, label);
                assert.strictEqual(!!summary.next, next);
                assert.deepEqual(snapshot.rules, [daily], "Expanded details retain the configured rules");
            });
        }

        QUnit.test("a running timer may have no deadline, a waiting timer requires one", async assert => {
            for (const invalid of [undefined, 0, -1, 0.5, Infinity, NaN, 2 ** 64, "1800000000000000"]) {
                timer.NextElapseUSecRealtime = invalid;
                unit.SubState = "running";
                assert.deepEqual(storage.scheduleSummary(await inspect()), { label: "Daily" });
                unit.SubState = "waiting";
                assert.deepEqual(storage.scheduleSummary(await inspect()), { label: "Unavailable", severity: "warning" });
            }
        });

        QUnit.test("manual requires absence on disk and in the manager", async assert => {
            files.delete(path);
            await assert.rejects(inspect(), unsupported, "Loaded timer without a file");
            Object.assign(unit, { LoadState: "not-found", FragmentPath: "", ActiveState: "inactive", SubState: "dead", UnitFileState: "" });
            assert.strictEqual(await inspect(), null);
            assert.deepEqual(calls, ["LoadUnit", "GetAll", "LoadUnit", "GetAll"]);
            failure = dbusError(systemd + ".NoSuchUnit");
            assert.strictEqual(await inspect(), null);
            fixture();
            await assert.rejects(inspect(), failure);
            failure = undefined;
            await assert.rejects(inspect(), unsupported, "Managed file missing in systemd");
        });

        QUnit.test("runtime state and optional timestamps are separate from configuration", async assert => {
            assert.deepEqual(await inspect(), {
                taskName: task.name,
                rules: [daily],
                tag: "original",
                deferReactivation: false,
                supportsDeferReactivation: true,
                activeState: "active",
                subState: "waiting",
                unitFileState: "enabled",
                nextElapseUSecRealtime: timer.NextElapseUSecRealtime,
                lastTriggerUSec: timer.LastTriggerUSec,
            });
            assert.deepEqual(calls, ["LoadUnit", "GetAll", "GetAll"]);
            Object.assign(unit, { ActiveState: "inactive", SubState: "dead", UnitFileState: "disabled" });
            timer.NextElapseUSecRealtime = 2 ** 64;
            delete timer.LastTriggerUSec;
            const result = await inspect();
            assert.strictEqual(result.activeState, "inactive");
            assert.strictEqual(result.unitFileState, "disabled");
            assert.strictEqual(result.subState, "dead");
            assert.strictEqual(result.nextElapseUSecRealtime, null);
            assert.strictEqual(result.lastTriggerUSec, null);
            timer.LastTriggerUSec = 0;
            assert.strictEqual((await inspect()).lastTriggerUSec, null);
        });

        QUnit.test("normalized calendars preserve file order and duplicate counts", async assert => {
            const rules = [week, daily, { ...week, weekdays: ["Mon", "Tue", "Wed", "Fri"] }];
            fixture(rules);
            const range = ["OnCalendar", "Mon..Wed,Fri *-*-* 02:00:00", 123];
            timer.TimersCalendar = [range, dailyEntry, [...dailyEntry.slice(0, 2), 456]];
            assert.deepEqual((await inspect()).rules, rules);
            timer.TimersCalendar = [range, range, dailyEntry];
            await assert.rejects(inspect(), unsupported);
            timer.TimersCalendar = [range, dailyEntry];
            await assert.rejects(inspect(), unsupported);
        });

        QUnit.test("reject unexpected, stale or incomplete unit and timer properties", async assert => {
            for (const [values, changes] of [
                [unit, {
                    Id: service,
                    Description: "Different name",
                    FragmentPath: "/other/" + name,
                    DropInPaths: ["override.conf"],
                    NeedDaemonReload: true,
                    LoadState: "error",
                    ActiveState: null,
                    SubState: 1,
                    UnitFileState: ""
                }],
                [timer, {
                    Unit: "other.service",
                    Persistent: false,
                    TimersMonotonic: [["OnBootUSec", 1, 2]],
                    TimersCalendar: [dailyEntry, dailyEntry],
                    DeferReactivation: "false"
                }],
            ]) {
                for (const [key, wrong] of Object.entries(changes)) {
                    const original = values[key];
                    values[key] = wrong;
                    await assert.rejects(inspect(), unsupported, key);
                    delete values[key];
                    if (original !== undefined && key !== "DeferReactivation") {
                        await assert.rejects(inspect(), unsupported, "Missing " + key);
                        values[key] = original;
                    }
                }
            }
            for (const entry of [["OnCalendar", "*-*-* 04:00:00", 0], ["Other", dailyEntry[1], 0], [], null]) {
                timer.TimersCalendar = [entry];
                await assert.rejects(inspect(), unsupported);
            }
        });

        for (const key of ["OnClockChange", "OnTimezoneChange"]) {
            QUnit.test(`${key} must be disabled or explicitly unsupported`, async assert => {
                for (const value of [true, "false"]) {
                    timer[key] = value;
                    await assert.rejects(inspect(), unsupported);
                }
                assert.false(calls.includes("Get"));
                delete timer[key];
                for (probe of [false, dbusError("org.freedesktop.DBus.Error.UnknownProperty")]) {
                    calls = [];
                    assert.deepEqual((await inspect()).rules, [daily]);
                    assert.deepEqual(calls, ["LoadUnit", "GetAll", "GetAll", "Get", key]);
                }
                for (probe of [true, "false"])
                    await assert.rejects(inspect(), unsupported);
                for (const error of ["AccessDenied", "Disconnected"]) {
                    probe = dbusError("org.freedesktop.DBus.Error." + error);
                    await assert.rejects(inspect(), probe);
                }
            });
        }

        QUnit.test("unsupported, disabled and enabled DeferReactivation are distinct", async assert => {
            delete timer.DeferReactivation;
            assert.false((await inspect()).supportsDeferReactivation);
            assert.deepEqual(calls, ["LoadUnit", "GetAll", "GetAll", "Get", "DeferReactivation"]);
            probe = false;
            assert.true((await inspect()).supportsDeferReactivation);
            fixture([daily], true);
            await assert.rejects(inspect(), unsupported);
            probe = dbusError("org.freedesktop.DBus.Error.UnknownProperty");
            await assert.rejects(inspect(), unsupported);
            timer.DeferReactivation = true;
            assert.true((await inspect()).deferReactivation);
            fixture();
            await assert.rejects(inspect(), unsupported);
        });

        QUnit.test("access and transport failures never imply Manual or unsupported capability", async assert => {
            delete timer.DeferReactivation;
            for (const error of ["org.freedesktop.DBus.Error.AccessDenied", "org.freedesktop.DBus.Error.Disconnected"]) {
                probe = dbusError(error);
                await assert.rejects(inspect(), probe);
                files.delete(path);
                failure = probe;
                await assert.rejects(inspect(), failure);
                fixture();
                failure = undefined;
            }
            metadata.set(path, { mode: 0o666 });
            await assert.rejects(inspect(), /unsafe/);
        });
    });

    QUnit.module("timer lifecycle", hooks => {
        const systemd = "org.freedesktop.systemd1";
        const root = "/org/freedesktop/systemd1";
        const object = root + "/unit/fixture";
        const rules = [{ frequency: "daily", time: "02:00" }];
        const open = cockpit.file;
        let saved, units, service, name, path, operations, signals, state, link, setEnabled;
        const replacement = [{ frequency: "hourly", minute: 25 }, { frequency: "daily", time: "18:30" }];
        const replace = (tag, schedules = replacement) => storage.replaceSchedule(units, saved, tag, schedules);
        const remove = tag => storage.removeSchedule(units, saved, tag);
        function existing(enabled = true, active = enabled) {
            files.set(path, serializeTimer(service, task.name, rules, state.supported).content);
            tags.set(path, "original");
            setEnabled(enabled);
            state.active = active;
            state.last = 12345;
            return tags.get(path);
        }
        const activate = () => storage.activateTimer(units, saved, rules);
        const at = step => error => error.progress?.step === step;

        async function lifecycleFixture(assert) {
            const saved = await storage.createTask(task);
            const service = `cockpit-rsync-${saved.id}.service`;
            const name = service.replace(/\.service$/, ".timer");
            const path = dir + "/" + name;
            const units = await storage.taskStorage(cockpit.dbus());
            const wants = dir + "/timers.target.wants";
            files.set(wants, null);
            metadata.set(wants, { type: "dir", mode: 0o755 });
            const link = wants + "/" + name;
            const operations = [];
            const signals = new Set();
            const state = {
                supported: true,
                enabled: false,
                active: false,
                stamp: true,
                last: 0,
                result: "done",
                next: 1800000000000000,
                finalCalls: [],
                job: [0, "/"],
                early: false,
                closeHandlers: new Set(),
            };
            function setEnabled(enabled) {
                state.enabled = enabled;
                if (enabled) {
                    files.set(link, path);
                    metadata.set(link, { type: "lnk", target: path });
                } else {
                    files.delete(link);
                    metadata.delete(link);
                }
            }
            units.bus.addEventListener = (event, handler) => state.closeHandlers.add(handler);
            units.bus.removeEventListener = (event, handler) => state.closeHandlers.delete(handler);
            units.bus.subscribe = (match, handler) => {
                assert.deepEqual(match, { path: root, interface: systemd + ".Manager", member: "JobRemoved" });
                signals.add(handler);
                return { remove: () => signals.delete(handler) };
            };
            units.bus.call = async (target, iface, method, args) => {
                if (state.offline) throw new Error("Bus disconnected");
                if (method === "Get" && args[1] === "UnitPath") return [{ v: [dir] }];
                if (operations.at(-1) === "StartUnit")
                    state.finalCalls.push([method, ...args]);
                if (method === "LoadUnit") {
                    if (args[0] === service && !files.has(dir + "/" + service)) {
                        state.checkedMissing = true;
                        throw Object.assign(new Error("Missing"), { name: systemd + ".NoSuchUnit" });
                    }
                    if (args[0] === service) return [service];
                    assert.deepEqual(args, [name]);
                    // GetUnit only looks up an object. LoadUnit can populate the manager's cache.
                    if (!state.loaded) state.content = files.get(path);
                    state.loaded = true;
                    return [object];
                }
                if (method === "GetAll" && target === service) {
                    const [values] = call(target, iface, method, args);
                    return [{ ...values, Job: { v: state.job } }];
                }
                if (method === "GetAll") {
                    assert.strictEqual(target, object);
                    const content = state.content;
                    const found = content !== undefined || state.external;
                    const props = args[0] === systemd + ".Unit"
                        ? {
                            Id: name,
                            Description: content?.match(/^Description=(.*)$/m)?.[1].replace(/%%/g, "%") ?? name,
                            FragmentPath: found ? path : "",
                            LoadState: found ? "loaded" : "not-found",
                            DropInPaths: [],
                            NeedDaemonReload: !!state.stale,
                            ActiveState: state.active ? "active" : "inactive",
                            SubState: state.active ? "waiting" : "dead",
                            Job: state.timerJob || [0, "/"],
                            UnitFileState: !found ? "" : state.enabled ? "enabled" : "disabled",
                            ...(state.active && state.finalUnit),
                        }
                        : {
                            Unit: service,
                            TimersMonotonic: [],
                            TimersCalendar: [...content.matchAll(/^OnCalendar=(.+)$/gm)].map(match => ["OnCalendar", match[1], 0]),
                            Persistent: true,
                            OnClockChange: false,
                            OnTimezoneChange: false,
                            LastTriggerUSec: state.last,
                            ...(state.active && state.next !== undefined && { NextElapseUSecRealtime: state.next }),
                            ...(state.supported ? { DeferReactivation: content.includes("DeferReactivation=true") } : {}),
                        };
                    return [Object.fromEntries(Object.entries(props).map(([key, v]) => [key, { v }]))];
                }
                if (method === "Get") {
                    assert.deepEqual(args, [systemd + ".Timer", "DeferReactivation"]);
                    throw Object.assign(new Error("Property unavailable"), {
                        name: state.probeError || "org.freedesktop.DBus.Error.UnknownProperty",
                    });
                }
                assert.strictEqual(target, root);
                assert.strictEqual(iface, systemd + ".Manager");
                if (method === "GetUnitFileLinks") {
                    assert.deepEqual(args, [name, false]);
                    if (state.linkError) throw state.linkError;
                    return [state.links || (files.has(link) ? [link] : [])];
                }
                if (method === "GetUnitFileState") {
                    assert.deepEqual(args, [name]);
                    return [files.has(link) ? "enabled" : "disabled"];
                }
                if (method === "GetUnit") {
                    assert.deepEqual(args, [name]);
                    if (state.loaded) return [object];
                    throw Object.assign(new Error("Not loaded"), { name: systemd + ".NoSuchUnit" });
                }
                operations.push(method);
                if (method === state.fail) throw new Error("Failed " + method);
                switch (method) {
                case "Reload":
                    if (state.replace) tags.set(path, "external");
                    if (state.failReload === operations.filter(op => op === "Reload").length) {
                        state.stale = files.has(path);
                        throw new Error("Reload failed");
                    }
                    if (!state.active && !state.enabled && !state.retained) {
                        state.loaded = false;
                        if (state.cleaned && !state.stamp) state.last = 0;
                    }
                    state.content = files.get(path);
                    state.stale = false;
                    return [];
                case "CleanUnit":
                    assert.deepEqual(args, [name, ["state"]]);
                    assert.false(state.active);
                    state.cleaned = true;
                    state.stamp = false;
                    return [];
                case "Subscribe":
                    return [];
                case "EnableUnitFiles":
                    assert.deepEqual(args, [[name], false, false]);
                    assert.false(state.stamp);
                    if (files.has(link)) return [true, []]; // force=false never replaces a link
                    setEnabled(true);
                    if (state.serviceChanged) tags.set(dir + "/" + service, "changed");
                    return [true, state.noLink ? [] : [["symlink", dir + "/timers.target.wants/" + name, path]]];
                case "DisableUnitFiles":
                    assert.deepEqual(args, [[name], false]);
                    assert.false(state.active);
                    assert.false(state.stamp);
                    setEnabled(false);
                    return [[["unlink", link, ""]]];
                case "StopUnit":
                    assert.deepEqual(args, [name, "fail"]);
                    assert.strictEqual(signals.size, 1);
                    if (!state.stopResult && !state.stillActive) state.active = false;
                    if (state.serviceStarted) activeState = "active";
                    for (const signal of signals)
                        signal("", "", "", [3, "/stop", name, state.stopResult || "done"]);
                    return ["/stop"];
                case "StartUnit": {
                    assert.deepEqual(args, [name, "fail"], "Only start the companion timer");
                    assert.true(state.enabled);
                    if (!state.keepHistory) assert.false(state.stamp);
                    assert.strictEqual(signals.size, 1);
                    const finish = () => {
                        state.active = state.result === "done" && !state.inactive;
                        for (const signal of signals) {
                            signal("", "", "", [1, "/other", name, "failed"]);
                            signal("", "", "", [2, "/job", service, "failed"]);
                            signal("", "", "", [2, "/job", name, state.result]);
                        }
                    };
                    if (state.disconnect) setTimeout(() => {
                        state.offline = true;
                        state.closeHandlers.forEach(handler => handler());
                    }, 0);
                    else if (state.early) finish();
                    else setTimeout(finish, 0);
                    return ["/job"];
                }
                default:
                    throw new Error("Unexpected method " + method);
                }
            };
            return { saved, units, service, name, path, operations, signals, state, link, setEnabled };
        }

        hooks.beforeEach(async assert => {
            ({ saved, units, service, name, path, operations, signals, state, link, setEnabled } = await lifecycleFixture(assert));
        });

        // Discard the caller's storage context and task snapshot, retaining only the host fixtures.
        async function reconnect() {
            state.offline = false;
            units = await storage.taskStorage({ ...units.bus });
            saved = (await storage.loadTask(saved.id)).task;
            operations.length = 0;
            return storage.inspectTimer(units, saved.id);
        }

        function afterCall(method, callback) {
            const call = units.bus.call;
            units.bus.call = async (...args) => {
                const reply = await call(...args);
                if (args[2] === method) {
                    units.bus.call = call;
                    callback(reply);
                }
                return reply;
            };
        }

        hooks.afterEach(assert => {
            cockpit.file = open;
            assert.strictEqual(signals.size, 0);
            assert.strictEqual(state.closeHandlers.size, 0);
            assert.strictEqual(files.get(dir + "/" + service), state.deleted ? undefined : serializeTask(loaded, created));
        });

        QUnit.module("task deletion", hooks => {
            let unit, tag;
            const inspect = () => storage.inspectTimer(units, saved.id);
            const erase = timer => storage.deleteTask(units, saved, tag, timer);

            hooks.beforeEach(assert => {
                unit = dir + "/" + service;
                tag = tags.get(unit);
                cockpit.file = file => ({
                    ...open(file),
                    replace(content, expected) {
                        assert.strictEqual(content, null);
                        assert.strictEqual(expected, file === unit ? tag : "original");
                        assert.false(state.active);
                        assert.false(state.enabled);
                        if (file === unit) {
                            assert.false(files.has(path));
                            operations.push("service");
                            if (state.conflict) tags.set(unit, "external");
                        } else {
                            assert.strictEqual(file, path);
                            operations.push("timer");
                        }
                        if (state.denied === file)
                            throw Object.assign(new Error("Permission denied"), { problem: "access-denied" });
                        const reply = open(file).replace(content, expected);
                        if (state.lost === file)
                            throw new Error("Reply lost");
                        return reply;
                    },
                });
            });

            QUnit.test("manual deletion preserves other tasks and all data", async assert => {
                const other = dir + "/cockpit-rsync-" + crypto.randomUUID() + ".service";
                files.set(other, serializeTask(edited, created));
                for (const folder of [...saved.sources, saved.destination]) {
                    files.set(folder, null);
                    files.set(folder + "/data", "unchanged");
                }
                const expected = new Map(files);
                expected.delete(unit);
                await erase(null);
                state.deleted = true;
                assert.deepEqual(operations, ["service", "Reload"]);
                assert.deepEqual([...files], [...expected]);
                assert.true(state.checkedMissing);
            });

            for (const enabled of [true, false]) {
                for (const active of [true, false]) {
                    QUnit.test(`scheduled deletion (enabled=${enabled}, active=${active}) cleans only the timer before the service`, async assert => {
                        existing(enabled, active);
                        await erase(await inspect());
                        state.deleted = true;
                        assert.deepEqual(operations, [
                            ...(active ? ["Subscribe", "StopUnit"] : []), "CleanUnit", ...(enabled ? ["DisableUnitFiles"] : []),
                            "Reload", "timer", "Reload", "service", "Reload",
                        ]);
                        assert.false(state.stamp);
                        assert.false(files.has(link));
                        assert.false(files.has(path));
                        assert.true(state.checkedMissing);
                    });
                }
            }

            QUnit.test("running, transitioning, failed or unverified service and pending jobs block all writes", async assert => {
                existing();
                const timer = await inspect();
                for (const status of ["active", "activating", "deactivating", "reloading", "failed"]) {
                    activeState = status;
                    await assert.rejects(erase(timer), hasProblem("task-busy"));
                }
                activeState = "inactive";
                for (const job of [[1, "/job"], [0, "/job"], undefined]) {
                    state.job = job;
                    await assert.rejects(erase(timer), hasProblem("task-busy"));
                }
                state.job = [0, "/"];
                state.timerJob = [2, "/pending"];
                await assert.rejects(erase(timer), hasProblem("task-busy"));
                assert.deepEqual(operations, []);
            });

            QUnit.test("reject unsupported files, unsafe metadata and changed service tags before touching the timer", async assert => {
                existing();
                const timer = await inspect();
                for (const info of [{ uid: 0 }, { type: "lnk" }, { mode: 0o666 }]) {
                    metadata.set(unit, info);
                    await assert.rejects(erase(timer), hasProblem("unsupported-task"));
                }
                metadata.clear();
                overrides = ["/etc/systemd/user/custom.conf"];
                await assert.rejects(erase(timer), hasProblem("unsupported-task"));
                overrides = [];
                tags.set(unit, "external");
                await assert.rejects(erase(timer), hasProblem("change-conflict"));
                assert.deepEqual(operations, []);
            });

            QUnit.test("reject unexpected timers, dangling links, missing schedules and external changes", async assert => {
                setEnabled(true);
                await assert.rejects(erase(null));
                existing();
                state.loaded = false;
                const timer = await inspect();
                await assert.rejects(erase(null));
                tags.set(path, "external");
                await assert.rejects(erase(timer), hasProblem("change-conflict"));
                tags.set(path, timer.tag);
                metadata.set(path, { type: "lnk" });
                await assert.rejects(erase(timer));
                metadata.delete(path);
                files.delete(path);
                state.loaded = false;
                state.active = false;
                setEnabled(false);
                await assert.rejects(erase(timer), hasProblem("change-conflict"));
                assert.deepEqual(operations, []);
            });

            QUnit.test("a newly published timer during manual service verification blocks deletion", async assert => {
                afterCall("GetUnitFileLinks", () => existing(false));
                await assert.rejects(erase(null), hasProblem("change-conflict"));
                assert.deepEqual(operations, []);
                assert.true(files.has(path));
            });

            QUnit.test("reject a changed schedule state and a timer which disappears during removal", async assert => {
                existing();
                const timer = await inspect();
                setEnabled(false);
                await assert.rejects(erase(timer), hasProblem("change-conflict"));
                assert.deepEqual(operations, []);
                setEnabled(true);
                afterCall("DisableUnitFiles", () => files.delete(path));
                await assert.rejects(erase(timer), hasProblem("change-conflict"));
                assert.false(operations.includes("service"));
            });

            QUnit.test("recheck the original service after the schedule was removed", async assert => {
                existing(false);
                afterCall("Reload", () => afterCall("Reload", () => tags.set(unit, "external")));
                await assert.rejects(erase(await inspect()), error => error.scheduleRemoved && error.problem === "change-conflict");
                assert.false(files.has(path));
                assert.false(operations.includes("service"));
            });

            QUnit.test("a pending start excludes deletion even before the systemd job exists", async assert => {
                const monitor = monitorTasks({ ...units.bus, subscribe: () => ({ remove() {} }) }, () => {});
                await monitor.ready;
                monitor.verified({ task: saved, object: service, unit: { ActiveState: { v: "inactive" } }, service: {} });
                const pending = Promise.withResolvers();
                const start = monitor.start(saved.id, () => pending.promise);
                await assert.rejects(erase(null), hasProblem("task-busy"));
                pending.reject(new Error("Cancelled verification"));
                await assert.rejects(start);
                monitor.close();
                assert.deepEqual(operations, ["Subscribe"]);
            });

            QUnit.test("one lock covers schedule removal, service deletion and competing edits", async assert => {
                existing();
                const timer = await inspect();
                const first = erase(timer);
                await assert.rejects(erase(timer), hasProblem("task-busy"));
                await assert.rejects(remove(timer.tag), hasProblem("task-busy"));
                await assert.rejects(storage.saveService(units, edited, saved.id, tag), hasProblem("task-busy"));
                await first;
                state.deleted = true;
                assert.strictEqual(operations.filter(op => op === "service").length, 1);
            });

            QUnit.test("a service starting during schedule removal is never stopped or deleted", async assert => {
                existing();
                state.serviceStarted = true;
                await assert.rejects(erase(await inspect()), hasProblem("task-busy"));
                assert.deepEqual(operations, ["Subscribe", "StopUnit"]);
                assert.true(files.has(path));
            });

            QUnit.test("failed timer removal preserves the service and reports the observed state", async assert => {
                existing();
                state.denied = path;
                await assert.rejects(erase(await inspect()), error => {
                    assert.ok(storage.deleteError(saved.name, error).includes("The timer is disabled."));
                    return error.progress.step === "remove";
                });
                assert.true(files.has(path));
                assert.false(operations.includes("service"));
            });

            QUnit.test("lost timer removal reply never proceeds to service deletion", async assert => {
                existing(false);
                state.lost = path;
                await assert.rejects(erase(await inspect()), error => error.progress.removed === null && error.progress.fileTag === null);
                assert.false(files.has(path));
                assert.false(operations.includes("service"));
            });

            QUnit.test("service tag conflict after schedule removal leaves the new service intact", async assert => {
                existing();
                state.conflict = true;
                await assert.rejects(erase(await inspect()), error => {
                    assert.ok(storage.deleteError(saved.name, error).startsWith("The schedule was removed."));
                    return error.scheduleRemoved && error.serviceMissing === false;
                });
                assert.strictEqual(tags.get(unit), "external");
                assert.false(files.has(path));
                assert.strictEqual(operations.at(-1), "service");
            });

            QUnit.test("a remaining systemd service prevents success even when the file is gone", async assert => {
                const call = units.bus.call;
                const object = root + "/unit/remaining";
                units.bus.call = async (target, iface, method, args) => {
                    if (method === "LoadUnit" && args[0] === service && !files.has(unit))
                        return [object];
                    if (method === "GetAll" && target === object)
                        return call(service, iface, method, args);
                    return call(target, iface, method, args);
                };
                await assert.rejects(erase(null), error => error.serviceMissing && error.problem === "change-conflict");
                state.deleted = true;
                assert.deepEqual(operations, ["service", "Reload"]);
            });

            for (const failure of ["lost reply", "reload", "reappeared"]) {
                QUnit.test(`service deletion with ${failure} verifies disk state without retrying`, async assert => {
                    if (failure === "lost reply") state.lost = unit;
                    if (failure === "reload") state.fail = "Reload";
                    if (failure === "reappeared") afterCall("Reload", () => files.set(unit, serializeTask(task, created)));
                    state.deleted = failure !== "reappeared";
                    await assert.rejects(erase(null), error => {
                        const message = storage.deleteError(saved.name, error);
                        assert.strictEqual(message.includes("The service file is gone"), state.deleted);
                        return error.serviceMissing === state.deleted;
                    });
                    assert.strictEqual(operations.filter(op => op === "service").length, 1);
                });
            }
        });

        QUnit.module("task forms", hooks => {
            const multiple = [
                { frequency: "weekly", weekdays: ["Mon", "Wed"], time: "07:05" },
                { frequency: "weekly", weekdays: ["Tue", "Thu", "Sun"], time: "20:15" },
                ...replacement,
                { frequency: "monthly", day: 31, time: "00:00" },
            ];
            const edit = () => storage.loadTaskForEdit(saved.id);
            const save = (...args) => storage.saveTaskForm(...args);
            const renamed = { ...task, name: "New 100% %h 旅行" };
            const settingsOnly = { ...edited, name: task.name };
            let unit;
            hooks.beforeEach(assert => {
                unit = dir + "/" + service;
                cockpit.dbus = () => units.bus;
                cockpit.file = file => ({
                    ...open(file),
                    replace(content, tag) {
                        if (file === unit) {
                            assert.false(state.active, "Never publish the service under a running timer");
                            operations.push("service");
                        } else {
                            assert.strictEqual(file, path);
                            assert.strictEqual(files.get(unit), serializeTask(loaded, created));
                        }
                        return open(file).replace(content, tag);
                    },
                });
                const call = units.bus.call;
                units.bus.call = (...args) => {
                    if (args[2] === "Reload")
                        loaded = [edited, renamed, settingsOnly].find(value => files.get(unit) === serializeTask(value, created)) ?? loaded;
                    return call(...args);
                };
            });

            async function create(schedules) {
                // Reserve the fixture's name for the form's first UUID, leaving file tags random.
                files.delete(unit);
                tags.delete(unit);
                const random = crypto.randomUUID;
                crypto.randomUUID = () => {
                    crypto.randomUUID = random;
                    return saved.id;
                };
                try {
                    return await save(task, schedules);
                } finally {
                    crypto.randomUUID = random;
                }
            }

            function loseServiceReply(afterWrite) {
                const file = cockpit.file;
                cockpit.file = name => name !== unit
                    ? file(name)
                    : {
                        ...file(name),
                        async replace(content, tag) {
                            const written = file(name).replace(content, tag);
                            afterWrite?.(written);
                            throw new Error("Reply lost");
                        },
                    };
            }

            for (const schedules of [[], multiple]) {
                const kind = schedules.length ? "scheduled" : "manual";
                QUnit.test(`${kind} create verifies the original service after a lost reply`, async assert => {
                    let connections = 0;
                    cockpit.dbus = () => {
                        connections++;
                        return { ...units.bus };
                    };
                    loseServiceReply(() => { hostTime = "2026-12-21T00:00:00Z" });
                    assert.deepEqual(await create(schedules), saved);
                    assert.strictEqual(connections, 2, "One fresh connection to verify the service");
                    assert.strictEqual(operations.filter(op => op === "service").length, 1);
                    assert.strictEqual(state.active, schedules.length > 0);
                    assert.deepEqual((await edit()).timer?.rules ?? [], schedules);
                });

                QUnit.test(`${kind} create refuses a different valid service at the original UUID`, async assert => {
                    let external;
                    loseServiceReply(tag => {
                        loaded = edited;
                        external = open(unit).replace(serializeTask(edited, created), tag);
                    });
                    const result = await create(schedules);
                    assert.strictEqual(result.id, saved.id);
                    assert.ok(result.title);
                    assert.notOk(result.retry);
                    assert.strictEqual(tags.get(unit), external);
                    assert.deepEqual(operations, ["service"]);
                    assert.false(files.has(path));
                });

                QUnit.test(`${kind} create allows correction after validation and a confirmed write denial`, async assert => {
                    const file = cockpit.file;
                    await assert.rejects(save({ ...task, destination: "/旅行/sub" }, schedules), hasProblem("invalid-task"));
                    cockpit.file = name => ({
                        ...file(name),
                        replace() { throw Object.assign(new Error("Denied"), { problem: "access-denied" }) },
                    });
                    await assert.rejects(create(schedules), hasProblem("access-denied"));
                    assert.false(files.has(unit));
                    assert.false(files.has(path));
                    cockpit.file = file;
                    assert.deepEqual(await create(schedules), saved);
                    assert.strictEqual(operations.filter(op => op === "service").length, 1);
                });
            }

            QUnit.test("scheduling retry after a lost service reply keeps the verified tag and UUID", async assert => {
                loseServiceReply();
                state.fail = "StartUnit";
                const partial = await create(multiple);
                const tag = tags.get(unit);
                assert.strictEqual(partial.retry.task.id, saved.id);
                assert.strictEqual(partial.retry.tag, tag);
                state.fail = undefined;
                assert.deepEqual(await save(task, multiple, partial.retry), saved);
                assert.strictEqual(tags.get(unit), tag);
                assert.strictEqual(operations.filter(op => op === "service").length, 1);
            });

            QUnit.test("manual create, no-op and manual edit", async assert => {
                assert.deepEqual(await create([]), saved);
                const original = await edit();
                assert.strictEqual(original.timer, null);
                assert.deepEqual(await save(task, [], original), saved);
                assert.deepEqual(operations, ["service"]);
                assert.deepEqual(await save(edited, [], original), { ...saved, ...edited });
                assert.deepEqual(operations, ["service", "service", "Reload"]);
                assert.false(files.has(path));
            });

            QUnit.test("scheduled creation and edit load every independent rule and both tags", async assert => {
                assert.deepEqual(await create(multiple), saved);
                assert.strictEqual(operations[0], "service");
                assert.strictEqual(operations.at(-1), "StartUnit");
                const original = await edit();
                assert.true(files.get(path).includes("[Unit]\nDescription=Photos 100%%\n\n[Timer]"));
                assert.deepEqual(original.timer.rules, multiple);
                assert.strictEqual(original.tag, tags.get(unit));
                assert.strictEqual(original.timer.tag, tags.get(path));
                operations.length = 0;
                assert.deepEqual(await save(task, multiple, original), saved);
                assert.deepEqual(operations, []);
            });

            QUnit.test("manual to scheduled, replace and remove the last rule without rewriting service", async assert => {
                const original = await edit();
                await save(task, multiple, original);
                assert.true(state.active);
                await save(task, rules, await edit());
                assert.deepEqual((await edit()).timer.rules, rules);
                await save(task, [], await edit());
                assert.strictEqual((await edit()).timer, null);
                assert.strictEqual(tags.get(unit), original.tag);
                assert.false(files.has(path));
                assert.false(files.has(link));
            });

            QUnit.test("service-only edit preserves active timer, file and trigger history", async assert => {
                const tag = existing();
                state.keepHistory = true;
                await save(settingsOnly, [{ frequency: "daily", time: "2:00" }], await edit());
                assert.deepEqual(operations, ["Subscribe", "StopUnit", "service", "Reload", "StartUnit"]);
                assert.strictEqual(tags.get(path), tag);
                assert.strictEqual(state.last, 12345);
                assert.true(state.stamp);
                assert.true(state.active);
            });

            QUnit.test("rename updates both descriptions without changing the schedule or trigger history", async assert => {
                existing();
                state.keepHistory = true;
                const before = files.get(path);
                assert.deepEqual(await save(renamed, rules, await edit()), { ...saved, ...renamed });
                assert.strictEqual(files.get(unit), serializeTask(renamed, created));
                assert.strictEqual(files.get(path), before.replace("Photos 100%%", "New 100%% %%h 旅行"));
                const updated = await edit();
                assert.strictEqual(updated.timer.taskName, renamed.name);
                await storage.verifyStart(units.bus, updated.task);
                assert.deepEqual(operations, ["Subscribe", "StopUnit", "service", "Reload", "Reload", "StartUnit"]);
                assert.strictEqual(state.last, 12345);
                assert.true(state.stamp && state.enabled && state.active);
            });

            QUnit.test("legacy timers gain a description only on explicit save", async assert => {
                const tag = existing();
                state.keepHistory = true;
                const legacy = "# Managed by cockpit-rsync. Format: 1\n\n[Timer]\nOnCalendar=*-*-* 02:00:00\n" +
                    "Persistent=true\n\n[Install]\nWantedBy=timers.target\n";
                files.set(path, legacy);
                const original = await edit();
                assert.deepEqual(original.timer.rules, rules);
                assert.strictEqual(files.get(path), legacy);
                assert.strictEqual(tags.get(path), tag);
                assert.deepEqual(operations, []);
                assert.deepEqual(await save(task, rules, original), saved);
                assert.strictEqual(files.get(path), legacy.replace("[Timer]", "[Unit]\nDescription=Photos 100%%\n\n[Timer]"));
                assert.strictEqual(tags.get(unit), original.tag);
                assert.strictEqual(state.last, 12345);
                assert.true(state.stamp && state.enabled && state.active);
                operations.length = 0;
                assert.deepEqual(await save(task, rules, await edit()), saved);
                assert.deepEqual(operations, []);
            });

            QUnit.test("a different timer description cannot be overwritten", async assert => {
                const tag = existing();
                files.set(path, files.get(path).replace("Photos", "Other"));
                await assert.rejects(edit(), hasProblem("unsupported-task"));
                await assert.rejects(replace(tag), hasProblem("unsupported-task"));
                assert.deepEqual(operations, []);
            });

            for (const enabled of [false, true]) {
                QUnit.test("inactive rename and schedule edits preserve enablement " + enabled, async assert => {
                    existing(enabled, false);
                    await save(edited, rules, await edit());
                    assert.strictEqual((await edit()).timer.taskName, edited.name);
                    assert.deepEqual(operations, ["service", "Reload", "Reload"]);
                    await save(edited, replacement, await edit());
                    assert.false(operations.includes("StartUnit"));
                    assert.false(state.active);
                    assert.strictEqual(state.enabled, enabled);
                });
            }

            for (const schedules of [multiple, []]) {
                QUnit.test("combined edit with " + (schedules.length ? "replacement" : "removal"), async assert => {
                    existing();
                    assert.deepEqual(await save(edited, schedules, await edit()), { ...saved, ...edited });
                    assert.deepEqual(operations.slice(0, 4), ["Subscribe", "StopUnit", "service", "Reload"]);
                    assert.deepEqual((await edit()).timer?.rules ?? [], schedules);
                    assert.strictEqual(state.active, schedules.length > 0);
                });
            }

            QUnit.test("invalid, incomplete, duplicate and overlapping drafts have no side effects", async assert => {
                existing();
                const original = await edit();
                for (const invalid of [{ frequency: "weekly", weekdays: [], time: "12:00" },
                    { frequency: "monthly", day: "", time: "09:00" }, { frequency: "daily", time: "2:00" },
                    { frequency: "hourly", minute: "" }, { frequency: "daily", time: "25:00" }]) {
                    await assert.rejects(save(task, [...rules, invalid]), hasProblem("invalid-task"));
                    await assert.rejects(save(edited, [...rules, invalid], original), hasProblem("invalid-task"));
                }
                await assert.rejects(save({ ...task, destination: "/旅行/sub" }, replacement, original), hasProblem("invalid-task"));
                await assert.rejects(save({ ...task, name: "" }, rules, original));
                assert.deepEqual(operations, []);
                assert.true(state.active);
            });

            QUnit.test("missing inspection permissions and newly appeared timers never imply manual", async assert => {
                const original = await edit();
                metadata.set(path, new Error("Denied"));
                await assert.rejects(edit(), hasProblem("unsupported-task"));
                await assert.rejects(save(edited, [], original));
                metadata.delete(path);
                existing();
                await assert.rejects(save(edited, [], original));
                assert.deepEqual(operations, []);
            });

            for (const kind of ["service", "timer", "deleted timer"]) {
                QUnit.test("reject an external change to the " + kind, async assert => {
                    existing();
                    const original = await edit();
                    if (kind === "deleted timer") {
                        files.delete(path);
                        state.loaded = state.active = false;
                        setEnabled(false);
                    } else {
                        tags.set(kind === "timer" ? path : unit, "different");
                    }
                    await assert.rejects(save(edited, replacement, original), hasProblem("change-conflict"));
                    await assert.rejects(save(edited, [], original), hasProblem("change-conflict"));
                    assert.deepEqual(operations, []);
                });
            }

            QUnit.test("service starts during timer stop, no write or automatic restart", async assert => {
                existing();
                state.serviceStarted = true;
                const result = await save(edited, replacement, await edit());
                assert.ok(result.title);
                assert.notOk(result.retry);
                assert.deepEqual(operations, ["Subscribe", "StopUnit"]);
            });

            QUnit.test("concurrent scheduling submissions cannot both publish", async assert => {
                const original = await edit();
                const first = save(task, rules, original);
                await assert.rejects(save(task, rules, original), hasProblem("task-busy"));
                await first;
                assert.strictEqual(operations.filter(op => op === "StartUnit").length, 1);
            });

            QUnit.test("activation failure offers explicit recovery of the same task, once", async assert => {
                state.fail = "StartUnit";
                const result = await create(multiple);
                assert.strictEqual(result.id, saved.id);
                assert.ok(result.title);
                assert.deepEqual(result.retry.recovery.rules, multiple);
                assert.strictEqual(result.detail, "The timer is inactive.");
                const tag = tags.get(unit);
                state.fail = undefined;
                operations.length = 0;
                assert.deepEqual(await save(task, multiple, result.retry), saved);
                assert.deepEqual(operations, ["Subscribe", "StartUnit"]);
                assert.strictEqual(tags.get(unit), tag);
            });

            QUnit.test("explicit retry refuses an externally disabled timer", async assert => {
                state.fail = "StartUnit";
                const result = await create(rules);
                state.fail = undefined;
                setEnabled(false);
                operations.length = 0;
                const conflict = await save(task, rules, result.retry);
                assert.strictEqual(conflict.detail, "The timer is disabled.");
                assert.notOk(conflict.retry);
                assert.deepEqual(operations, []);
            });

            QUnit.test("a failed timer preflight can be retried without creating another service", async assert => {
                state.linkError = new Error("Unavailable");
                const partial = await create(rules);
                assert.strictEqual(partial.retry.task.id, saved.id);
                assert.strictEqual(partial.retry.timer, null);
                state.linkError = undefined;
                assert.deepEqual(await save(task, rules, partial.retry), saved);
                assert.strictEqual(operations.filter(op => op === "service").length, 1);
            });

            QUnit.test("a service verification failure never reaches timer activation", async assert => {
                overrides = ["/unverified.conf"];
                const partial = await create(rules);
                assert.strictEqual(partial.id, saved.id);
                assert.notOk(partial.retry);
                assert.deepEqual(operations, ["service"]);
            });

            QUnit.test("manual to scheduled with changed service on older systemd", async assert => {
                state.supported = false;
                const original = await edit();
                assert.deepEqual(await save(edited, multiple, original), { ...saved, ...edited });
                assert.deepEqual(operations.slice(0, 2), ["service", "Reload"]);
                assert.false(files.get(path).includes("DeferReactivation"));
                assert.true(state.active);
            });

            QUnit.test("an external disable while updating settings prevents a restart", async assert => {
                existing();
                afterCall("Reload", () => setEnabled(false));
                const partial = await save(edited, rules, await edit());
                assert.strictEqual(partial.detail, "The timer is disabled.");
                assert.notOk(partial.retry);
                assert.false(operations.includes("StartUnit"));
            });

            QUnit.test("a lost reply after publication never authorizes an automatic retry", async assert => {
                const file = cockpit.file;
                cockpit.file = name => name !== path
                    ? file(name)
                    : {
                        ...file(name),
                        replace(content, tag) {
                            file(name).replace(content, tag);
                            throw new Error("Disconnected");
                        },
                    };
                const partial = await create(rules);
                assert.strictEqual(partial.id, saved.id);
                assert.notOk(partial.retry);
                assert.true(files.has(path));
                assert.deepEqual(operations, ["service"]);
            });

            QUnit.test("partial update binds recovery to the new service tag", async assert => {
                existing();
                state.fail = "EnableUnitFiles";
                const result = await save(edited, multiple, await edit());
                assert.ok(result.title);
                assert.strictEqual(result.retry.recovery.serviceTag, tags.get(unit));
                state.fail = undefined;
                assert.deepEqual(await save(edited, multiple, result.retry), { ...saved, ...edited });
                assert.strictEqual(operations.filter(op => op === "service").length, 1);
            });

            QUnit.test("an external change to the stopped timer prevents the service write", async assert => {
                existing();
                afterCall("StopUnit", () => tags.set(path, "external"));
                const partial = await save(edited, rules, await edit());
                assert.notOk(partial.retry);
                assert.deepEqual(operations, ["Subscribe", "StopUnit"]);
                assert.strictEqual(tags.get(path), "external");
            });

            QUnit.test("retry completes a rename after a denied timer write without rewriting the service", async assert => {
                const tag = existing();
                state.keepHistory = true;
                const file = cockpit.file;
                cockpit.file = name => name !== path
                    ? file(name)
                    : {
                        ...file(name),
                        replace() { throw Object.assign(new Error("Denied"), { problem: "access-denied" }) },
                    };
                const partial = await save(renamed, rules, await edit());
                cockpit.file = file;
                assert.strictEqual(partial.retry.recovery.tag, tag);
                assert.false(state.active);
                assert.deepEqual(await save(renamed, rules, partial.retry), { ...saved, ...renamed });
                assert.strictEqual((await edit()).timer.taskName, renamed.name);
                assert.strictEqual(operations.filter(op => op === "service").length, 1);
                assert.true(state.stamp && state.enabled && state.active);
            });

            QUnit.test("a rename retry preserves history after a failed timer restart", async assert => {
                existing();
                state.keepHistory = true;
                state.fail = "StartUnit";
                const partial = await save(edited, rules, await edit());
                state.fail = undefined;
                assert.deepEqual(await save(edited, rules, partial.retry), { ...saved, ...edited });
                assert.true(state.stamp);
                assert.strictEqual(state.last, 12345);
                assert.strictEqual(operations.filter(op => op === "service").length, 1);
            });

            QUnit.test("partial removal reports deletion and never recreates a task", async assert => {
                existing();
                state.failReload = 2;
                const result = await save(task, [], await edit());
                assert.ok(result.title.includes("removed"));
                assert.notOk(result.retry);
                assert.false(files.has(path));
                assert.false(operations.includes("StartUnit"));
            });
        });

        for (const supported of [true, false]) {
            QUnit.test(`first activation with DeferReactivation support ${supported}`, async assert => {
                state.supported = supported;
                state.early = supported;
                const result = await activate();
                assert.deepEqual(result.rules, rules);
                assert.strictEqual(result.tag, tags.get(path));
                assert.strictEqual(result.activeState, "active");
                assert.strictEqual(result.subState, "waiting");
                assert.strictEqual(result.nextElapseUSecRealtime, state.next);
                assert.deepEqual(state.finalCalls, [
                    ["LoadUnit", name], ["GetAll", systemd + ".Unit"], ["GetAll", systemd + ".Timer"],
                    ...(supported ? [] : [["Get", systemd + ".Timer", "DeferReactivation"]]),
                ]);
                assert.strictEqual(result.unitFileState, "enabled");
                assert.strictEqual(result.deferReactivation, supported);
                assert.strictEqual(files.get(path), serializeTimer(service, task.name, rules, supported).content);
                assert.deepEqual(operations, ["Reload", ...(supported ? ["Reload"] : []), "CleanUnit",
                    "Subscribe", "EnableUnitFiles", "Reload", "StartUnit"]);
                await assert.rejects(activate());
                assert.strictEqual(operations.filter(method => method === "StartUnit").length, 1);
            });
        }

        QUnit.test("running timer needs no next execution time", async assert => {
            state.finalUnit = { SubState: "running" };
            state.next = undefined;
            const result = await activate();
            assert.strictEqual(result.subState, "running");
            assert.strictEqual(result.nextElapseUSecRealtime, null);
            assert.strictEqual(state.finalCalls.length, 3);
        });

        QUnit.test("known capability avoids upgrade and concurrent requests are rejected", async assert => {
            units.supportsDeferReactivation = true;
            const pending = activate();
            await assert.rejects(activate(), hasProblem("task-busy"));
            assert.true((await pending).deferReactivation);
            assert.strictEqual(operations.filter(method => method === "Reload").length, 2);
        });

        QUnit.test("reject invalid inputs, unsafe services and existing timers before publication", async assert => {
            await assert.rejects(storage.activateTimer(units, { ...saved, id: "../bad" }, rules), hasProblem("invalid-task"));
            await assert.rejects(storage.activateTimer(units, saved, []), hasProblem("invalid-task"));
            overrides = ["/other.conf"];
            await assert.rejects(activate(), hasProblem("unsupported-task"));
            overrides = [];
            activeState = "active";
            await assert.rejects(activate(), hasProblem("task-busy"));
            activeState = "inactive";
            state.job = [1, "/other"];
            await assert.rejects(activate(), hasProblem("task-busy"));
            state.job = [0, "/"];
            state.external = true;
            await assert.rejects(activate(), at("preflight"));
            assert.false(files.has(path));
            state.external = false;
            state.loaded = false; // The next scenario starts with a different unit on disk.
            files.set(path, serializeTimer(service, task.name, rules, false).content);
            tags.set(path, "existing");
            await assert.rejects(activate(), hasProblem("change-conflict"));
            assert.strictEqual(tags.get(path), "existing");
            assert.deepEqual(operations, []);
        });

        QUnit.test("permission denial and creation conflict never enable or overwrite", async assert => {
            cockpit.file = file => ({
                ...open(file),
                replace() { throw Object.assign(new Error("Denied"), { problem: "access-denied" }) },
            });
            await assert.rejects(activate(), hasProblem("access-denied"));
            assert.false(files.has(path));
            cockpit.file = file => ({
                ...open(file),
                replace(content, tag) {
                    files.set(file, "external");
                    tags.set(file, "external");
                    return open(file).replace(content, tag);
                },
            });
            await assert.rejects(activate(), hasProblem("change-conflict"));
            assert.strictEqual(files.get(path), "external");
            assert.deepEqual(operations, []);
        });

        QUnit.test("failed readback reports publication without retries", async assert => {
            cockpit.file = file => ({
                ...open(file),
                replace: (content, tag) => open(file).replace(content + "# changed", tag),
            });
            await assert.rejects(activate(), error => error.problem === "timer-unverified" && error.progress.published === true);
            assert.true(files.has(path));
            assert.deepEqual(operations, []);
        });

        for (const [label, options, step] of [
            ["retained trigger", { last: 123 }, "verify-created"],
            ["unknown history", { last: null }, "verify-created"],
            ["timer replaced", { replace: true }, "verify-created"],
            ["capability denied", { supported: false, probeError: "org.freedesktop.DBus.Error.AccessDenied" }, "verify-created"],
            ["reload failed", { fail: "Reload" }, "verify-created"],
            ["clean failed", { fail: "CleanUnit" }, "clean"],
            ["subscription failed", { fail: "Subscribe" }, "subscribe"],
            ["enable failed", { fail: "EnableUnitFiles" }, "enable"],
            ["link not created", { noLink: true }, "enable"],
            ["service changed", { serviceChanged: true }, "verify-enabled"],
            ["start rejected", { fail: "StartUnit" }, "start"],
            ["bus disconnected", { disconnect: true }, "start"],
            ["job failed", { result: "failed" }, "start"],
            ["job canceled", { result: "canceled" }, "start"],
            ["inactive after completion", { inactive: true }, "verify-active"],
            ["failed after completion", { finalUnit: { ActiveState: "failed" } }, "verify-active"],
            ["disabled after completion", { finalUnit: { UnitFileState: "disabled" } }, "verify-active"],
            ["elapsed timer", { finalUnit: { SubState: "elapsed" } }, "verify-active"],
            ["unexpected substate", { finalUnit: { SubState: "other" } }, "verify-active"],
            ["missing substate", { finalUnit: { SubState: undefined } }, "verify-active"],
            ["invalid substate", { finalUnit: { SubState: 1 } }, "verify-active"],
            ["missing next execution", { next: undefined }, "verify-active"],
            ["zero next execution", { next: 0 }, "verify-active"],
            ["invalid next execution", { next: "invalid" }, "verify-active"],
            ["infinite next execution", { next: 2 ** 64 }, "verify-active"],
        ]) {
            QUnit.test(label + " reports partial progress", async assert => {
                Object.assign(state, options);
                await assert.rejects(activate(), error => {
                    assert.strictEqual(error.progress.published, true);
                    assert.strictEqual(error.progress.enabled, step === "enable" ? null : state.enabled);
                    const job = step === "verify-active" ? "done" : options.result ?? null;
                    assert.strictEqual(error.progress.jobResult, operations.includes("StartUnit") ? job : undefined);
                    return at(step)(error);
                });
                assert.true(files.has(path));
                assert.strictEqual(operations.includes("StartUnit"), ["start", "verify-active"].includes(step));
            });
        }

        for (const supported of [true, false]) {
            QUnit.test(`replace triggered schedule, DeferReactivation support ${supported}`, async assert => {
                state.supported = supported;
                const tag = existing();
                const result = await replace(tag);
                assert.deepEqual(result.rules, replacement);
                assert.strictEqual(result.deferReactivation, supported);
                assert.notStrictEqual(result.tag, tag);
                assert.strictEqual(result.activeState, "active");
                assert.strictEqual(result.unitFileState, "enabled");
                assert.strictEqual(result.lastTriggerUSec, null);
                assert.deepEqual(operations, ["Subscribe", "StopUnit", "CleanUnit", "DisableUnitFiles", "Reload",
                    "Reload", "EnableUnitFiles", "Reload", "StartUnit"]);
            });
        }

        QUnit.test("remove a triggered schedule, repeat removal and recreate", async assert => {
            const tag = existing();
            assert.strictEqual(await remove(tag), null);
            assert.false(files.has(path));
            assert.false(files.has(link));
            assert.false(state.stamp);
            assert.deepEqual(operations, ["Subscribe", "StopUnit", "CleanUnit", "DisableUnitFiles", "Reload", "Reload"]);
            operations.length = 0;
            assert.strictEqual(await remove(tag), null);
            assert.deepEqual(operations, []);
            assert.strictEqual((await activate()).lastTriggerUSec, null);
        });

        QUnit.test("unchanged schedule keeps the original file, history and state", async assert => {
            const tag = existing();
            const result = await replace(tag, [{ frequency: "daily", time: "2:00" }]);
            assert.strictEqual(result.tag, tag);
            assert.strictEqual(result.lastTriggerUSec, 12345);
            assert.deepEqual(operations, []);
        });

        for (const enabled of [true, false]) {
            QUnit.test(`preserve inactive state, enabled ${enabled}`, async assert => {
                const result = await replace(existing(enabled, false));
                assert.strictEqual(result.unitFileState, enabled ? "enabled" : "disabled");
                assert.strictEqual(result.activeState, "inactive");
                assert.false(operations.includes("StopUnit"));
                assert.false(operations.includes("StartUnit"));
                assert.strictEqual(operations.includes("EnableUnitFiles"), enabled);
                assert.strictEqual(operations.includes("DisableUnitFiles"), enabled);
            });
        }

        for (const schedules of [rules, replacement]) {
            QUnit.test(`reject ${schedules === rules ? "unchanged" : "changed"} schedule for a disabled but active timer`, async assert => {
                const tag = existing(false, true);
                await assert.rejects(replace(tag, schedules), hasProblem("unsupported-task"));
                assert.deepEqual(operations, []);
                assert.strictEqual(tags.get(path), tag);
                assert.true(state.stamp);
                assert.true(state.active);
                assert.false(state.enabled);
            });
        }

        QUnit.test("recovery expecting a disabled timer refuses an externally started timer", async assert => {
            state.fail = "CleanUnit";
            const { progress } = await activate().catch(error => error);
            state.fail = undefined;
            state.active = true;
            operations.length = 0;
            await assert.rejects(storage.recoverSchedule(units, saved, progress.recovery), hasProblem("change-conflict"));
            assert.deepEqual(operations, []);
            assert.strictEqual(tags.get(path), progress.fileTag);
            assert.true(state.active);
            assert.false(state.enabled);
        });

        QUnit.test("explicit removal stops a disabled but active timer without changing enablement", async assert => {
            const tag = existing(false, true);
            assert.strictEqual(await remove(tag), null);
            assert.deepEqual(operations, ["Subscribe", "StopUnit", "CleanUnit", "Reload", "Reload"]);
            assert.false(state.active);
            assert.false(state.stamp);
            assert.false(files.has(path));
        });

        QUnit.test("preflight rejects conflicts and unverified schedules without stopping", async assert => {
            const tag = existing();
            await assert.rejects(replace(tag, []), hasProblem("invalid-task"));
            await assert.rejects(replace("stale"), hasProblem("change-conflict"));
            await assert.rejects(remove("stale"), hasProblem("change-conflict"));
            activeState = "active";
            await assert.rejects(replace(tag), hasProblem("task-busy"));
            await assert.rejects(remove(tag), hasProblem("task-busy"));
            activeState = "inactive";
            state.timerJob = [2, "/pending"];
            await assert.rejects(remove(tag), hasProblem("task-busy"));
            state.timerJob = null;
            state.links = [link, "/other/link"];
            await assert.rejects(replace(tag), hasProblem("unsupported-task"));
            state.links = undefined;
            metadata.set(link, { type: "lnk", target: "/foreign" });
            await assert.rejects(remove(tag), hasProblem("change-conflict"));
            files.set(path, files.get(path) + "Other=true\n");
            await assert.rejects(replace(tag), hasProblem("unsupported-task"));
            assert.deepEqual(operations, []);
        });

        QUnit.test("concurrent operations exclude only the same task", async assert => {
            const tag = existing();
            const pending = replace(tag);
            await assert.rejects(remove(tag), hasProblem("task-busy"));
            await assert.rejects(activate(), hasProblem("task-busy"));
            const other = { ...saved, id: crypto.randomUUID() };
            await assert.rejects(storage.replaceSchedule(units, other, tag, rules), hasProblem("not-found"));
            await pending;
        });

        for (const [label, options, step] of [
            ["stop rejected", { fail: "StopUnit" }, "stop"],
            ["stop canceled", { stopResult: "canceled" }, "stop"],
            ["still active", { stillActive: true }, "verify-stopped"],
            ["service started during stop", { serviceStarted: true }, "verify-stopped"],
            ["history inaccessible", { fail: "CleanUnit" }, "clean"],
            ["disable denied", { fail: "DisableUnitFiles" }, "disable"],
            ["disable reload failed", { failReload: 1 }, "verify-disabled"],
            ["retained in memory", { retained: true }, "verify-unloaded"],
            ["external edit during reload", { replace: true }, "replace"],
            ["replacement reload failed", { failReload: 2 }, "verify-replaced"],
            ["enable denied", { fail: "EnableUnitFiles" }, "enable"],
            ["activation failed", { result: "failed" }, "start"],
            ["invalid final activation", { next: 0 }, "verify-active"],
        ]) {
            QUnit.test(`replacement stops safely on ${label}`, async assert => {
                const tag = existing();
                const before = files.get(path);
                Object.assign(state, options);
                await assert.rejects(replace(tag), error => {
                    assert.strictEqual(error.progress.step, step);
                    if (error.progress.published !== true) assert.strictEqual(files.get(path), before);
                    if (step === "verify-unloaded") assert.strictEqual(error.progress.observed.activeState, "inactive");
                    return true;
                });
                assert.strictEqual(operations.includes("StartUnit"), ["start", "verify-active"].includes(step));
                assert.true(files.has(path));
            });
        }

        QUnit.test("conditional deletion rejects external changes and leaves the external file", async assert => {
            const tag = existing();
            cockpit.file = file => ({
                ...open(file),
                replace(content, expected) {
                    assert.strictEqual(file, path);
                    assert.strictEqual(content, null);
                    files.set(file, "external");
                    tags.set(file, "external");
                    return open(file).replace(content, expected);
                },
            });
            await assert.rejects(remove(tag), hasProblem("change-conflict"));
            assert.strictEqual(files.get(path), "external");
            assert.false(state.active);
        });

        QUnit.test("removal reports confirmed deletion even if the final reload fails", async assert => {
            state.failReload = 2;
            const tag = existing();
            await assert.rejects(remove(tag), error => at("verify-removed")(error) && error.progress.removed === true);
            assert.strictEqual(await remove(tag), null);
            files.set(link, path);
            await assert.rejects(remove(tag), hasProblem("unsupported-task"));
        });

        for (const kind of ["activation", "replacement", "disable"]) {
            QUnit.test(`explicit recovery after partial ${kind}`, async assert => {
                state.fail = kind === "disable" ? "DisableUnitFiles" : "StartUnit";
                const failed = kind === "activation" ? activate() : replace(existing());
                const failure = await failed.catch(error => error);
                const { recovery, observed } = failure.progress;
                assert.strictEqual(observed.activeState, "inactive");
                assert.strictEqual(observed.tag, recovery.tag);
                state.fail = undefined;
                operations.length = 0;
                const result = await storage.recoverSchedule(units, saved, recovery);
                assert.deepEqual(result.rules, kind === "activation" ? rules : replacement);
                assert.strictEqual(result.activeState, "active");
                if (kind !== "disable") assert.strictEqual(result.tag, recovery.tag, "No duplicate publication");
            });
        }

        QUnit.test("recover a verified replacement after a failed reload without rewriting", async assert => {
            state.failReload = 2;
            const failure = await replace(existing()).catch(error => error);
            const { fileTag, observed, recovery } = failure.progress;
            assert.strictEqual(observed, undefined);
            assert.strictEqual(fileTag, tags.get(path));
            assert.strictEqual(recovery.tag, fileTag);
            assert.false(state.active);
            const restored = await storage.recoverSchedule(units, saved, recovery);
            assert.strictEqual(restored.tag, fileTag);
            assert.deepEqual(restored.rules, replacement);
            assert.strictEqual(restored.activeState, "active");
        });

        QUnit.test("uncertain replacement never adopts a file without a confirmed write tag", async assert => {
            const tag = existing();
            cockpit.file = file => ({
                ...open(file),
                replace(content, expected) {
                    open(file).replace(content, expected);
                    throw new Error("Reply lost");
                },
            });
            const { progress } = await replace(tag).catch(error => error);
            assert.strictEqual(progress.published, null);
            assert.strictEqual(progress.fileTag, tags.get(path));
            assert.strictEqual(progress.recovery, undefined);
            assert.false(state.active);
            assert.false(state.enabled);
        });

        QUnit.test("disabled schedule stays disabled during recovery", async assert => {
            state.failReload = 2;
            const failure = await replace(existing(false)).catch(error => error);
            const restored = await storage.recoverSchedule(units, saved, failure.progress.recovery);
            assert.strictEqual(restored.unitFileState, "disabled");
            assert.strictEqual(restored.activeState, "inactive");
            assert.false(operations.includes("StartUnit"));
        });

        QUnit.test("recovery restores enablement alone for an inactive timer on older systemd", async assert => {
            state.supported = false;
            state.fail = "EnableUnitFiles";
            const { progress } = await replace(existing(true, false)).catch(error => error);
            state.fail = undefined;
            operations.length = 0;
            const restored = await storage.recoverSchedule(units, saved, progress.recovery);
            assert.strictEqual(restored.tag, progress.fileTag);
            assert.strictEqual(restored.unitFileState, "enabled");
            assert.strictEqual(restored.activeState, "inactive");
            assert.false(operations.includes("StartUnit"));
        });

        QUnit.test("external enablement blocks recovery before a stale timer is reloaded", async assert => {
            state.failReload = 2;
            const { progress } = await replace(existing()).catch(error => error);
            setEnabled(true);
            operations.length = 0;
            await assert.rejects(storage.recoverSchedule(units, saved, progress.recovery), hasProblem("unsupported-task"));
            assert.deepEqual(operations, []);
            assert.true(state.enabled);
        });

        QUnit.test("recovery refuses an externally replaced file", async assert => {
            state.fail = "EnableUnitFiles";
            const failure = await replace(existing()).catch(error => error);
            tags.set(path, "external");
            operations.length = 0;
            await assert.rejects(storage.recoverSchedule(units, saved, failure.progress.recovery), hasProblem("change-conflict"));
            assert.deepEqual(operations, []);
        });

        QUnit.test("an external stop and disable supersede earlier recovery intent", async assert => {
            state.fail = "Subscribe";
            const tag = existing();
            const { progress } = await replace(tag).catch(error => error);
            assert.strictEqual(progress.observed.activeState, "active");
            assert.strictEqual(progress.observed.unitFileState, "enabled");
            state.fail = undefined;
            state.active = false;
            setEnabled(false);
            assert.strictEqual(tags.get(path), tag);
            operations.length = 0;
            await assert.rejects(storage.recoverSchedule(units, saved, progress.recovery), hasProblem("change-conflict"), "Require a fresh decision");
            assert.deepEqual(operations, [], "Do not change the externally stopped and disabled timer");
            assert.false(state.enabled);
            assert.false(state.active);
        });

        for (const [failure, change] of [["Subscribe", "stop"], ["Subscribe", "disable"], ["StartUnit", "disable"], ["StartUnit", "start"]]) {
            QUnit.test(`external ${change} after ${failure} failure invalidates recovery`, async assert => {
                state.fail = failure;
                const { progress } = await replace(existing()).catch(error => error);
                state.fail = undefined;
                if (change === "disable")
                    setEnabled(false);
                else
                    state.active = change === "start";
                operations.length = 0;
                await assert.rejects(storage.recoverSchedule(units, saved, progress.recovery), hasProblem("change-conflict"));
                assert.deepEqual(operations, [], "Leave the administrator's changes intact");
                assert.strictEqual(tags.get(path), progress.fileTag);
            });
        }

        QUnit.test("recovery requires a fresh runtime state with no pending job", async assert => {
            state.fail = "StartUnit";
            const { progress } = await activate().catch(error => error);
            state.fail = undefined;
            operations.length = 0;
            state.timerJob = [4, "/pending"];
            await assert.rejects(storage.recoverSchedule(units, saved, progress.recovery), hasProblem("task-busy"));
            assert.deepEqual(operations, []);
            state.timerJob = [0, "/"];
            state.active = true;
            state.finalUnit = { ActiveState: undefined };
            await assert.rejects(storage.recoverSchedule(units, saved, progress.recovery), hasProblem("unsupported-task"));
            assert.deepEqual(operations, []);
        });

        QUnit.test("a lost disable reply cannot authorize reactivation", async assert => {
            afterCall("DisableUnitFiles", () => { throw new Error("Reply lost") });
            const { progress } = await replace(existing()).catch(error => error);
            assert.strictEqual(progress.enabled, null, "The request outcome is unknown");
            assert.strictEqual(progress.observed.unitFileState, "disabled");
            assert.strictEqual(progress.observed.activeState, "inactive");
            assert.strictEqual(progress.recovery, undefined);
            assert.false(operations.includes("EnableUnitFiles"));
            assert.false(operations.includes("StartUnit"));
        });

        QUnit.test("successful start with invalid final state reports the still active timer", async assert => {
            state.next = 0;
            const { progress } = await activate().catch(error => error);
            assert.strictEqual(progress.step, "verify-active");
            assert.strictEqual(progress.jobResult, "done");
            assert.strictEqual(progress.observed.activeState, "active");
            assert.strictEqual(progress.observed.unitFileState, "enabled");
            assert.strictEqual(progress.observed.nextElapseUSecRealtime, null);
            assert.deepEqual(operations.slice(operations.indexOf("StartUnit")), ["StartUnit"]);
            assert.true(files.has(link));
            assert.strictEqual(progress.fileTag, tags.get(path));
        });

        QUnit.test("lost start reply after early completion preserves the observed active timer", async assert => {
            state.early = true;
            afterCall("StartUnit", () => { throw new Error("Reply lost") });
            const { progress } = await activate().catch(error => error);
            assert.strictEqual(progress.step, "start");
            assert.strictEqual(progress.jobResult, null);
            assert.strictEqual(progress.observed.activeState, "active");
            assert.deepEqual(operations.slice(operations.indexOf("StartUnit")), ["StartUnit"]);
            assert.true(files.has(link));
        });

        QUnit.test("disconnect after submission leaves runtime unknown until fresh inspection", async assert => {
            state.disconnect = true;
            const { progress } = await activate().catch(error => error);
            assert.strictEqual(progress.jobResult, null);
            assert.strictEqual(progress.observed, undefined);
            assert.strictEqual(progress.recovery, undefined, "An unconfirmed start must not authorize reactivation");
            assert.strictEqual(progress.fileTag, tags.get(path));
            assert.deepEqual(operations.slice(operations.indexOf("StartUnit")), ["StartUnit"]);
            state.active = true; // The manager completed the job while disconnected.
            const current = await reconnect();
            assert.strictEqual(current.activeState, "active");
            assert.strictEqual(current.unitFileState, "enabled");
            assert.deepEqual(operations, []);
        });

        for (const [method, enablement] of [["CleanUnit", "disabled"], ["StartUnit", "enabled"]]) {
            QUnit.test(`ordinary retry after ${method} failure preserves the inactive timer`, async assert => {
                state.fail = method;
                await assert.rejects(activate(), error => error.progress.published && error.progress.observed.activeState === "inactive");
                state.fail = undefined;
                const current = await reconnect();
                assert.strictEqual(current.unitFileState, enablement);
                await assert.rejects(activate(), hasProblem("change-conflict"));
                const retry = await replace(current.tag, rules);
                assert.strictEqual(retry.activeState, "inactive");
                assert.strictEqual(retry.unitFileState, enablement);
                assert.strictEqual(retry.tag, current.tag);
                assert.deepEqual(operations, []);
            });
        }

        for (const method of ["CleanUnit", "DisableUnitFiles"]) {
            QUnit.test(`interruption at ${method} after stop loses prior activation intent on refresh`, async assert => {
                state.fail = method;
                const tag = existing();
                await assert.rejects(replace(tag), error => error.progress.stopResult === "done");
                state.fail = undefined;
                const current = await reconnect();
                assert.strictEqual(current.activeState, "inactive");
                assert.strictEqual(current.unitFileState, "enabled");
                assert.strictEqual(current.tag, tag);
                assert.deepEqual(current.rules, rules);
                const retry = await replace(current.tag);
                assert.deepEqual(retry.rules, replacement);
                assert.strictEqual(retry.activeState, "inactive");
                assert.strictEqual(retry.unitFileState, "enabled");
                assert.false(operations.includes("StartUnit"));
            });
        }

        QUnit.test("failed compatibility reload leaves the published timer ahead of systemd", async assert => {
            state.failReload = 2;
            await assert.rejects(activate(), at("upgrade"));
            const file = await storage.loadTimer(units, saved.id);
            assert.true(file.deferReactivation);
            assert.false(state.content.includes("DeferReactivation=true"));
            await assert.rejects(reconnect(), hasProblem("unsupported-task"));
            await assert.rejects(activate(), hasProblem("unsupported-task"));
            assert.strictEqual(tags.get(path), file.tag);
            assert.deepEqual(operations, []);
        });

        QUnit.test("refresh after failed replacement reload blocks ordinary edits of stale state", async assert => {
            state.failReload = 2;
            const original = existing();
            await assert.rejects(replace(original), at("verify-replaced"));
            const file = await storage.loadTimer(units, saved.id);
            assert.notStrictEqual(file.tag, original);
            assert.deepEqual(file.rules, replacement);
            await assert.rejects(reconnect(), hasProblem("unsupported-task"));
            await assert.rejects(replace(file.tag), hasProblem("unsupported-task"));
            assert.strictEqual(tags.get(path), file.tag);
            assert.deepEqual(operations, []);
        });

        QUnit.test("completed deletion survives refresh after the final reload fails", async assert => {
            state.failReload = 2;
            const tag = existing();
            await assert.rejects(remove(tag), at("verify-removed"));
            assert.strictEqual(await reconnect(), null);
            assert.strictEqual(await remove(tag), null);
            assert.false(files.has(link));
            assert.deepEqual(operations, []);
        });

        QUnit.test("an intentionally disabled timer stays disabled after refresh and editing", async assert => {
            existing(false);
            const current = await reconnect();
            const result = await replace(current.tag);
            assert.strictEqual(result.unitFileState, "disabled");
            assert.strictEqual(result.activeState, "inactive");
            assert.false(files.has(link));
            assert.false(operations.includes("StartUnit"));
        });

        QUnit.test("fresh inspection compares the loaded calendar independently of file contents", async assert => {
            const tag = existing();
            await storage.inspectTimer(units, saved.id);
            const edited = serializeTimer(service, task.name, replacement, true).content;
            const newTag = open(path).replace(edited, tag);
            assert.notStrictEqual(state.content, edited);
            await assert.rejects(reconnect(), hasProblem("unsupported-task"));
            await assert.rejects(remove(newTag), hasProblem("unsupported-task"));
            assert.strictEqual(files.get(path), edited);
            assert.deepEqual(operations, []);
        });

        QUnit.test("enablement creates only the expected persistent link", async assert => {
            const result = await activate();
            assert.strictEqual(result.unitFileState, "enabled");
            assert.strictEqual(files.get(link), path);
            assert.deepEqual(metadata.get(link), { type: "lnk", target: path });
            assert.deepEqual(await units.bus.call(root, systemd + ".Manager", "GetUnitFileLinks", [name, false]), [[link]]);
        });

        for (const issue of ["additional link", "missing link", "wrong target"]) {
            QUnit.test(`reject ${issue} even if UnitFileState reports enabled`, async assert => {
                const extra = dir + "/other.target.wants/" + name;
                afterCall("EnableUnitFiles", ([, changes]) => {
                    if (issue === "additional link") {
                        files.set(extra, path);
                        state.links = [link, extra];
                        changes.push(["symlink", extra, path]);
                    } else if (issue === "missing link") {
                        state.links = [link]; // The manager still reports the expected path.
                        files.delete(link);
                        metadata.delete(link);
                    } else {
                        files.set(link, "/foreign");
                        metadata.set(link, { type: "lnk", target: "/foreign" });
                    }
                });
                await assert.rejects(activate(), "Reject conflicting enablement");
                assert.false(operations.includes("StartUnit"), "Check links before starting");
                assert.false(operations.includes("DisableUnitFiles"));
                assert.false(state.active);
                if (issue === "additional link") assert.strictEqual(files.get(extra), path);
                if (issue === "missing link") assert.false(files.has(link));
                if (issue === "wrong target") assert.strictEqual(files.get(link), "/foreign");
            });
        }

        QUnit.test("a dangling enablement link prevents first publication", async assert => {
            state.links = []; // A dangling link need not be visible to the manager.
            files.set(link, path);
            metadata.set(link, { type: "lnk", target: path });
            await assert.rejects(activate());
            assert.false(files.has(path), "Reject a dangling enablement link before publishing a timer");
            assert.strictEqual(files.get(link), path);
            assert.false(operations.includes("StartUnit"));
            assert.deepEqual(operations, []);
        });

        QUnit.test("an extra link reported only by GetUnitFileLinks blocks start", async assert => {
            const extra = dir + "/other.target.wants/" + name;
            afterCall("EnableUnitFiles", () => {
                files.set(extra, path);
                state.links = [link, extra];
            });
            await assert.rejects(activate(), error => at("verify-enabled")(error) && error.progress.enabled === true);
            assert.false(operations.includes("StartUnit"));
            assert.false(operations.includes("DisableUnitFiles"));
            assert.strictEqual(files.get(extra), path);
            assert.strictEqual(files.get(link), path);
        });

        for (const error of ["UnknownMethod", "AccessDenied"]) {
            QUnit.test(`GetUnitFileLinks ${error} prevents publication`, async assert => {
                state.linkError = Object.assign(new Error(error), { name: "org.freedesktop.DBus.Error." + error });
                await assert.rejects(activate(), failure => failure === state.linkError);
                assert.false(files.has(path));
                assert.deepEqual(operations, []);
            });
        }

        QUnit.test("older manager can report FileNotFound only before publication", async assert => {
            state.supported = false;
            state.linkError = Object.assign(new Error("Missing"), { name: "org.freedesktop.DBus.Error.FileNotFound" });
            files.set(link, path);
            metadata.set(link, { type: "lnk", target: path });
            await assert.rejects(activate(), hasProblem("change-conflict"));
            assert.false(files.has(path));
            assert.deepEqual(operations, []);
            setEnabled(false);
            const missing = state.linkError;
            afterCall("Reload", () => { state.linkError = undefined });
            const result = await activate();
            assert.strictEqual(result.activeState, "active");
            state.linkError = missing;
            operations.length = 0;
            await assert.rejects(remove(result.tag), failure => failure === missing);
            assert.deepEqual(operations, []);
            assert.true(state.active);
        });

        QUnit.test("an inaccessible link or redirected wants directory prevents publication", async assert => {
            metadata.set(link, Object.assign(new Error("Denied"), { problem: "access-denied" }));
            await assert.rejects(activate(), hasProblem("access-denied"));
            metadata.delete(link);
            metadata.set(dir + "/timers.target.wants", { type: "lnk", target: "/foreign" });
            await assert.rejects(activate());
            assert.false(files.has(path));
            assert.deepEqual(operations, []);
        });

        QUnit.test("an external link added after stop prevents broad disablement", async assert => {
            const extra = dir + "/other.target.wants/" + name;
            afterCall("CleanUnit", () => {
                files.set(extra, path);
                state.links = [link, extra];
            });
            const tag = existing();
            await assert.rejects(remove(tag), at("disable"));
            assert.false(operations.includes("DisableUnitFiles"));
            assert.strictEqual(files.get(extra), path);
            assert.strictEqual(tags.get(path), tag);
        });

        function editDuring(method) {
            const tag = existing();
            const external = serializeTimer(service, task.name, replacement, true).content;
            afterCall(method, () => open(path).replace(external, tag));
            return { tag, external };
        }

        for (const method of ["Subscribe", "CleanUnit"]) {
            QUnit.test(`preserve an external edit during ${method} and refuse disablement`, async assert => {
                const { tag, external } = editDuring(method);
                // A loaded calendar mismatch or a stale tag must prevent deletion.
                await assert.rejects(remove(tag), error => ["change-conflict", "unsupported-task"].includes(error.problem));
                assert.strictEqual(files.get(path), external);
                assert.notStrictEqual(tags.get(path), tag);
                assert.false(operations.includes("DisableUnitFiles"));
                assert.true(files.has(link));
            });
        }

        QUnit.test("a timer changed during subscription must not be stopped", async assert => {
            const { tag, external } = editDuring("Subscribe");
            await assert.rejects(remove(tag));
            assert.false(operations.includes("StopUnit"), "Verify the original tag before stopping");
            assert.deepEqual(operations, ["Subscribe"]);
            assert.true(state.active);
            assert.true(state.stamp);
            assert.strictEqual(files.get(path), external);
            assert.strictEqual(files.get(link), path);
        });

        for (const change of ["tag", "job", "link"]) {
            QUnit.test(`a changed ${change} during subscription prevents replacement before stop`, async assert => {
                const tag = existing();
                afterCall("Subscribe", () => {
                    if (change === "tag") open(path).replace(files.get(path), tag);
                    if (change === "job") state.timerJob = [4, "/pending"];
                    if (change === "link") metadata.set(link, { type: "lnk", target: "/foreign" });
                });
                await assert.rejects(replace(tag), hasProblem(change === "job" ? "task-busy" : "change-conflict"));
                assert.deepEqual(operations, ["Subscribe"]);
                assert.true(state.active);
                assert.true(state.stamp);
                assert.strictEqual(metadata.get(link).target, change === "link" ? "/foreign" : path);
            });
        }

        QUnit.test("external service change invalidates recovery even when the timer tag matches", async assert => {
            state.fail = "StartUnit";
            const { progress } = await activate().catch(error => error);
            const unit = dir + "/" + service;
            open(unit).replace(files.get(unit), tags.get(unit));
            state.fail = undefined;
            operations.length = 0;
            await assert.rejects(storage.recoverSchedule(units, saved, progress.recovery), hasProblem("change-conflict"));
            assert.deepEqual(operations, []);
        });

        QUnit.test("independent valid tasks can start concurrently while duplicates are excluded", async assert => {
            const other = await lifecycleFixture(assert);
            const first = activate();
            const second = storage.activateTimer(other.units, other.saved, rules);
            await assert.rejects(activate(), hasProblem("task-busy"));
            const results = await Promise.all([first, second]);
            assert.deepEqual(results.map(timer => timer.activeState), ["active", "active"]);
            assert.deepEqual(results.map(timer => timer.tag), [tags.get(path), tags.get(other.path)]);
            assert.notStrictEqual(path, other.path);
            assert.strictEqual(other.signals.size, 0);
            assert.strictEqual(other.state.closeHandlers.size, 0);
            assert.strictEqual(files.get(dir + "/" + other.service), serializeTask(task, created));
        });
    });
});
