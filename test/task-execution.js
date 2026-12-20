// SPDX-License-Identifier: LGPL-2.1-or-later

import QUnit from "qunit";
import { monitorTasks, systemd } from "../src/tasks/task-execution.ts";

const path = id => `/org/freedesktop/systemd1/unit/cockpit_2drsync_2d${id}_2eservice`;
const idle = { ActiveState: { v: "inactive" }, SubState: { v: "dead" } };
const running = { ActiveState: { v: "activating" }, SubState: { v: "start" } };
const success = { Result: { v: "success" }, ExecMainCode: { v: 1 }, ExecMainStatus: { v: 0 } };

async function fixture(error) {
    const signals = new Map();
    const events = new EventTarget();
    const states = {};
    const bus = {
        subscribe({ member }, callback) {
            signals.set(member, callback);
            return { remove: () => signals.delete(member) };
        },
        async call(object, iface, method, args) {
            if (method === "GetAll")
                return bus.read(object, iface, args);
            if (error)
                throw Object.assign(new Error(), { name: error });
        },
        addEventListener: events.addEventListener.bind(events),
        removeEventListener: events.removeEventListener.bind(events),
        close: () => events.dispatchEvent(new Event("close")),
    };
    const monitor = monitorTasks(bus, (id, value) => { states[id] = value });
    await monitor.ready;
    return {
        states,
        signals,
        monitor,
        bus,
        verify: (id, unit = idle, service = { Result: { v: "success" } }) =>
            monitor.verified({ task: { id }, object: path(id), unit, service }),
        change: (id, props, invalidated = [], iface = props.ActiveState ? "Unit" : "Service") =>
            signals.get("PropertiesChanged")(path(id), "", "", [systemd + "." + iface, props, invalidated]),
        unload: id => signals.get("UnitRemoved")("", "", "", [id, path(id)]),
    };
}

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
