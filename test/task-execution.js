// SPDX-License-Identifier: LGPL-2.1-or-later

import QUnit from "qunit";
import { monitorTasks, systemd } from "../src/tasks/task-execution.ts";

const path = id => `/org/freedesktop/systemd1/unit/cockpit_2drsync_2d${id}_2eservice`;
const idle = { ActiveState: { v: "inactive" }, SubState: { v: "dead" } };
const running = { ActiveState: { v: "activating" }, SubState: { v: "start" } };
const success = { Result: { v: "success" }, ExecMainCode: { v: 1 }, ExecMainStatus: { v: 0 } };

async function fixture(error, schedules) {
    const signals = new Map();
    const jobs = new Set();
    const events = new EventTarget();
    const states = {};
    const bus = {
        subscribe({ member }, callback) {
            if (member === "JobRemoved") {
                jobs.add(callback);
                return { remove: () => jobs.delete(callback) };
            }
            signals.set(member, callback);
            return { remove: () => signals.delete(member) };
        },
        async call(object, iface, method, args) {
            if (method === "StartUnit" || method === "StopUnit")
                return bus.request(method, ...args);
            if (method === "GetAll")
                return bus.read(object, iface, args);
            if (error)
                throw Object.assign(new Error(), { name: error });
        },
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
        close: () => events.dispatchEvent(new Event("close")),
    };
    const monitor = monitorTasks(bus, (id, value) => { states[id] = value }, schedules);
    await monitor.ready;
    return {
        states,
        signals,
        monitor,
        bus,
        jobs,
        finish: (id, job, result) => jobs.forEach(listener => listener("", "", "", [1, job, `cockpit-rsync-${id}.service`, result])),
        verify: (id, unit = idle, service = { Result: { v: "success" } }) =>
            monitor.verified({ task: { id }, object: path(id), unit, service }),
        change: (id, props, invalidated = [], iface = props.ActiveState ? "Unit" : "Service") =>
            signals.get("PropertiesChanged")(path(id), "", "", [systemd + "." + iface, props, invalidated]),
        unload: id => signals.get("UnitRemoved")("", "", "", [id, path(id)]),
    };
}

QUnit.test("fast start correlates early results by job and service, not method acceptance", async assert => {
    const { verify, monitor, bus, change, finish, states, unload, jobs } = await fixture();
    verify("a");
    bus.request = (method, name, mode) => {
        assert.deepEqual([method, name, mode], ["StartUnit", "cockpit-rsync-a.service", "fail"]);
        finish("a", "/other", "failed");
        change("a", running);
        change("a", success);
        change("a", idle);
        unload("a");
        finish("a", "/one", "done");
        finish("b", "/one", "failed");
        return ["/one"];
    };
    await monitor.start("a", async () => {});
    assert.equal(states.a, "completed");
    assert.equal(jobs.size, 0);
    verify("b");
    bus.request = () => {
        finish("b", "/two", "done");
        return ["/two"];
    };
    await monitor.start("b", async () => {});
    assert.equal(states.b, "idle", "a job alone does not establish a successful exit");
});

QUnit.test("simultaneous starts, duplicate suppression and intentional stop", async assert => {
    const { verify, monitor, bus, change, finish, states, jobs } = await fixture();
    verify("a");
    verify("b");
    const checked = async () => {};
    bus.request = (method, name, mode) => {
        if (method === "StopUnit") {
            assert.deepEqual([name, mode], ["cockpit-rsync-a.service", "replace"]);
            finish("a", "/a", "canceled");
            change("a", { ActiveState: { v: "deactivating" } });
            change("a", { Result: { v: "exit-code" }, ExecMainStatus: { v: 20 } });
            change("a", { ActiveState: { v: "failed" } });
            finish("a", "/stop", "done");
            return ["/stop"];
        }
        const id = name === "cockpit-rsync-a.service" ? "a" : "b";
        change(id, running);
        return ["/" + id];
    };
    const a = monitor.start("a", checked);
    const b = monitor.start("b", checked);
    await assert.rejects(monitor.start("a", checked));
    assert.deepEqual(states, { a: "running", b: "running" });
    const stop = monitor.stop("a");
    assert.equal(states.a, "stopping");
    await assert.rejects(monitor.stop("a"));
    await Promise.all([a, stop]);
    change("a", { ActiveState: { v: "failed" } });
    assert.equal(states.a, "stopped");
    change("b", { Result: { v: "exit-code" }, ExecMainStatus: { v: 20 } });
    change("b", { ActiveState: { v: "failed" } });
    finish("b", "/b", "failed");
    await assert.rejects(b, /failed/);
    assert.equal(states.b, "failed");
    change("a", running);
    assert.equal(states.a, "running");
    assert.equal(jobs.size, 0);
});

QUnit.test("a successful stop job cannot mask an rsync transfer error", async assert => {
    const { verify, monitor, bus, change, finish, states } = await fixture();
    const failure = { Result: { v: "exit-code" }, ExecMainCode: { v: 1 }, ExecMainStatus: { v: 23 } };
    for (const id of ["before", "after", "service-last"]) {
        verify(id, running);
        bus.request = () => ["/stop"];
        const stop = monitor.stop(id);
        change(id, { ActiveState: { v: "deactivating" } });
        if (id === "before")
            change(id, failure);
        if (id !== "after")
            change(id, { ActiveState: { v: "failed" } });
        finish(id, "/stop", "done");
        await stop;
        if (id !== "before")
            change(id, failure);
        if (id === "after")
            change(id, { ActiveState: { v: "failed" } });
        assert.equal(states[id], "failed", id);
    }
});

QUnit.test("a no-op stop cannot mask an independent completion or failure", async assert => {
    const { verify, monitor, bus, change, finish, states } = await fixture();
    for (const id of ["completed", "failed"]) {
        verify(id, running);
        bus.request = () => {
            if (id === "completed") {
                change(id, success);
                change(id, idle);
            } else {
                change(id, { ActiveState: { v: "failed" } });
            }
            finish(id, "/stop", "done");
            return ["/stop"];
        };
        await monitor.stop(id);
        assert.equal(states[id], id);
    }
});

QUnit.test("revalidation, external starts, failed requests and cleanup", async assert => {
    const { verify, monitor, bus, change, states, jobs } = await fixture();
    const checked = async () => {};
    verify("a");
    await assert.rejects(monitor.start("unverified", checked));
    await assert.rejects(monitor.start("a", async () => { throw new Error("changed") }), /changed/);
    await assert.rejects(monitor.start("a", async () => change("a", running)));
    assert.equal(jobs.size, 0);
    bus.request = () => { throw new Error("denied") };
    await assert.rejects(monitor.stop("a"), /denied/);
    assert.equal(states.a, "running");
    change("a", idle);
    await assert.rejects(monitor.start("a", checked), /denied/);
    assert.equal(jobs.size, 0);
    bus.request = () => ["/pending"];
    const pending = monitor.start("a", checked);
    await Promise.resolve();
    monitor.close();
    await assert.rejects(pending, /closed/);
    assert.equal(jobs.size, 0);
});

QUnit.test("only relevant invalidations refresh the affected interface", async assert => {
    const { states, verify, change, bus } = await fixture();
    verify("a", running);
    bus.read = (object, iface, args) => {
        assert.deepEqual([object, iface, args], [path("a"), "org.freedesktop.DBus.Properties", [systemd + ".Unit"]]);
        assert.step("read");
        return [idle];
    };
    await change("a", {}, ["Description"], "Unit");
    assert.verifySteps([]);
    const pending = change("a", {}, ["ActiveState", "SubState"], "Unit");
    assert.equal(states.a, "unknown");
    await pending;
    assert.verifySteps(["read"]);
    assert.equal(states.a, "idle");
    verify("b", idle, success);
    bus.read = () => { throw new Error("unit unavailable") };
    await change("b", {}, ["ExecMainStatus"]);
    assert.equal(states.b, "unknown");
    change("b", { ExecMainStatus: { v: 1 } });
    assert.equal(states.b, "idle");
});

QUnit.test("partial discovery signals supplement only the same execution", async assert => {
    const { states, change, verify, unload } = await fixture();
    change("a", idle);
    verify("a", idle, success);
    assert.equal(states.a, "completed");
    change("a", running);
    change("a", { ExecMainCode: { v: 1 } });
    change("a", idle);
    assert.equal(states.a, "idle", "previous exit status cannot complete a new run");
    change("b", running);
    change("b", idle);
    verify("b", idle, success);
    assert.equal(states.b, "idle", "late snapshot cannot restore the prior run");
    change("c", { ExecMainStatus: { v: 20 } });
    verify("c", idle, success);
    assert.equal(states.c, "idle", "newer exit status takes precedence");
    change("d", idle);
    unload("d");
    change("d", idle);
    verify("d", idle, success);
    assert.equal(states.d, "idle", "an unloaded unit's snapshot cannot complete its replacement");
});

QUnit.test("late refresh cannot undo newer events, unloading or cleanup", async assert => {
    const { states, verify, change, unload, bus, monitor } = await fixture();
    for (const id of ["newer", "unloaded", "closed"]) {
        verify(id, running);
        const { promise, resolve } = Promise.withResolvers();
        bus.read = () => promise;
        const pending = change(id, {}, ["ActiveState"], "Unit");
        assert.equal(states[id], "unknown");
        if (id === "newer")
            change(id, { ActiveState: { v: "failed" } });
        else if (id === "unloaded")
            unload(id);
        else
            monitor.close();
        resolve([idle]);
        await pending;
    }
    assert.deepEqual(states, { newer: "failed", unloaded: "unknown", closed: "unknown" });
});

QUnit.test("refreshing ActiveState preserves exit evidence only for the same run", async assert => {
    const { states, verify, change, unload, bus } = await fixture();
    verify("a", running);
    const unit = Promise.withResolvers();
    bus.read = () => unit.promise;
    const pending = change("a", {}, ["ActiveState"], "Unit");
    assert.equal(states.a, "unknown");
    await change("a", success);
    unit.resolve([running]);
    await pending;
    assert.equal(states.a, "running");
    change("a", idle);
    unload("a");
    assert.equal(states.a, "completed");

    verify("b", idle, success);
    await change("b", {}, ["ActiveState"], "Unit");
    change("b", idle);
    assert.equal(states.b, "idle", "a new run cannot reuse the previous success");
});

QUnit.test("overlapping refreshes fill only properties that are still missing", async assert => {
    const { states, verify, change, bus } = await fixture();
    verify("a", idle, success);
    const unit = Promise.withResolvers();
    bus.read = () => unit.promise;
    const pending = change("a", {}, ["ActiveState", "SubState"], "Unit");
    bus.read = () => [success];
    await change("a", {}, ["ExecMainStatus"]);
    change("a", { ActiveState: { v: "inactive" } });
    unit.resolve([{ ...idle, ActiveState: { v: "failed" } }]);
    await pending;
    assert.equal(states.a, "completed");
});

QUnit.test("independent oneshots, completion before unload and a new run", async assert => {
    const { states, verify, change, unload } = await fixture(systemd + ".AlreadySubscribed");
    verify("a");
    verify("b", running);
    assert.deepEqual(states, { a: "idle", b: "running" });
    change("a", running);
    change("b", { ActiveState: { v: "deactivating" } });
    assert.deepEqual(states, { a: "running", b: "stopping" });
    change("a", success);
    change("a", idle);
    unload("a");
    change("b", { Result: { v: "exit-code" }, ExecMainStatus: { v: 20 } });
    change("b", { ActiveState: { v: "failed" } });
    assert.deepEqual(states, { a: "completed", b: "failed" });
    change("a", running);
    assert.equal(states.a, "running");
    unload("a");
    assert.equal(states.a, "unknown");
});

QUnit.test("fast execution and newer signals win over late verification", async assert => {
    const { states, verify, change, unload } = await fixture();
    change("a", success);
    change("a", idle);
    unload("a");
    change("b", running);
    assert.deepEqual(states, {}, "never publish unverified units");
    verify("a", running);
    verify("b", idle, success);
    assert.deepEqual(states, { a: "completed", b: "running" });
    change("b", idle);
    assert.equal(states.b, "idle", "no evidence the new run succeeded");
});

QUnit.test("subscription failure, disconnection and cleanup", async assert => {
    const failed = await fixture("org.freedesktop.DBus.Error.AccessDenied");
    failed.verify("a", running);
    assert.deepEqual(failed.states, {}, "no status available");
    const disposed = await fixture();
    disposed.verify("a", idle, success);
    disposed.monitor.close();
    disposed.verify("b");
    assert.deepEqual(disposed.states, { a: "completed" }, "closing ignores disconnect and late discovery");
    assert.equal(disposed.signals.size, 0);
    const { bus, states, verify, monitor, signals, change } = await fixture();
    verify("a", running);
    bus.close();
    change("a", idle);
    assert.equal(states.a, "unknown");
    monitor.close();
    assert.equal(signals.size, 0);
    verify("b");
    assert.deepEqual(states, { a: "unknown" });
});

QUnit.module("schedule monitoring", () => {
    const timerPath = id => path(id).replace(/service$/, "timer");
    const waiting = {
        activeState: "active",
        subState: "waiting",
        unitFileState: "enabled",
        rules: [{ frequency: "daily", time: "02:00" }],
        nextElapseUSecRealtime: 1800000000000000,
    };

    async function watch(inspect) {
        const timers = {};
        const reads = [];
        const result = await fixture(undefined, {
            async inspect(id) {
                reads.push(id);
                return inspect(id);
            },
            update(id, value) { timers[id] = value },
        });
        const signal = (member, ...args) => result.signals.get(member)("", "", "", args);
        return {
            ...result,
            reads,
            timers,
            signal,
            timerChange: (id, iface, fields, invalid = []) =>
                result.signals.get("PropertiesChanged")(timerPath(id), "", "", [systemd + "." + iface, fields, invalid]),
        };
    }

    QUnit.test("deletion leaves other jobs monitored and discards late reads for the deleted timer", async assert => {
        const pending = Promise.withResolvers();
        const { verify, timers, monitor, bus, reads, signal, states, finish } = await watch(id => id === "a" ? pending.promise : null);
        const reading = verify("a");
        await verify("b", running);
        bus.request = () => ["/stop"];
        const stop = monitor.stop("b");
        monitor.forget("a");
        await signal("Reloading", false);
        await verify("b");
        assert.strictEqual(states.b, "stopping");
        finish("b", "/stop", "done");
        await stop;
        assert.strictEqual(states.b, "stopped");
        pending.resolve(waiting);
        await reading;
        assert.deepEqual(reads, ["a", "b", "b"]);
        assert.strictEqual(timers.a, undefined);
        await assert.rejects(monitor.start("a", async () => {}));
        monitor.close();
    });

    QUnit.test("timer and execution signals stay independent without repeated discovery", async assert => {
        const { monitor, verify, states, reads, timers, timerChange, change, signals } = await watch(() => waiting);
        await verify("a");
        await verify("b");
        await timerChange("a", "Unit", { ActiveState: { v: "inactive" }, SubState: { v: "dead" }, UnitFileState: { v: "disabled" } });
        assert.strictEqual(timers.a.unitFileState, "disabled");
        assert.strictEqual(timers.a.activeState, "inactive");
        assert.strictEqual(timers.a.subState, "dead");
        assert.strictEqual(timers.b, waiting);
        assert.deepEqual(states, { a: "idle", b: "idle" });
        await timerChange("b", "Timer", { NextElapseUSecRealtime: { v: 1900000000000000 } });
        assert.strictEqual(timers.b.nextElapseUSecRealtime, 1900000000000000);
        await timerChange("b", "Timer", { NextElapseUSecRealtime: { v: 2 ** 64 } });
        await change("b", running);
        assert.strictEqual(timers.b.nextElapseUSecRealtime, null);
        assert.strictEqual(states.b, "running");
        await timerChange("a", "Timer", { LastTriggerUSec: { v: 42 } });
        await timerChange("unknown", "Unit", running);
        assert.deepEqual(reads, ["a", "b"]);
        monitor.close();
        assert.strictEqual(signals.size, 0);
    });

    QUnit.test("manager refresh discovers creation, edits and removal, even after a failed read", async assert => {
        let current = null;
        const { verify, timers, states, monitor, signal, timerChange, reads } = await watch(id => {
            if (id === "bad") throw new Error("Denied");
            return current;
        });
        await Promise.all([verify("bad"), verify("good")]);
        assert.strictEqual(timers.bad, undefined);
        assert.strictEqual(timers.good, null);
        assert.strictEqual(states.bad, "idle");
        current = waiting;
        await signal("UnitFilesChanged");
        assert.strictEqual(timers.good, waiting);
        current = { ...waiting, rules: [{ frequency: "hourly", minute: 12 }] };
        await signal("Reloading", true);
        assert.strictEqual(timers.good, waiting);
        await signal("Reloading", false);
        assert.strictEqual(timers.good, current);
        reads.length = 0;
        current = { ...current, nextElapseUSecRealtime: 1900000000000000 };
        await timerChange("good", "Timer", {}, ["NextElapseUSecRealtime"]);
        assert.strictEqual(timers.good, current);
        assert.deepEqual(reads, ["good"]);
        current = null;
        await signal("UnitRemoved", "a.timer", timerPath("good"));
        assert.strictEqual(timers.good, null);
        await signal("UnitRemoved", "a.timer", timerPath("good"));
        assert.deepEqual(reads, ["good", "good"], "Do not reload garbage-collected manual timers");
        monitor.close();
    });

    QUnit.test("a signal during inspection invalidates the late result and coalesces further changes", async assert => {
        const pending = Promise.withResolvers();
        let current = pending.promise;
        const { verify, timers, monitor, timerChange, reads } = await watch(() => current);
        const first = verify("a");
        await timerChange("a", "Timer", {}, ["TimersCalendar"]);
        await timerChange("a", "Unit", { UnitFileState: { v: "disabled" } });
        current = { ...waiting, unitFileState: "disabled" };
        pending.resolve(waiting);
        await first;
        assert.strictEqual(timers.a, current);
        assert.deepEqual(reads, ["a", "a"]);
        monitor.close();
    });

    QUnit.test("disconnect clears stale deadlines and cleanup ignores pending inspections", async assert => {
        const pending = Promise.withResolvers();
        const { bus, verify, monitor, signals, timers } = await watch(id => id === "a" ? waiting : pending.promise);
        await verify("a");
        const reading = verify("b");
        bus.close();
        assert.strictEqual(timers.a, undefined);
        monitor.close();
        pending.resolve(waiting);
        await reading;
        assert.strictEqual(timers.b, undefined);
        assert.strictEqual(signals.size, 0);
    });
});
