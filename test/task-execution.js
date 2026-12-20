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
        async call() {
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
        states, signals, monitor, bus,
        verify: (id, unit = idle, service = { Result: { v: "success" } }) =>
            monitor.verified({ task: { id }, object: path(id), unit, service }),
        change: (id, props) => signals.get("PropertiesChanged")(path(id), "", "",
            [systemd + (props.ActiveState ? ".Unit" : ".Service"), props]),
        unload: id => signals.get("UnitRemoved")("", "", "", [id, path(id)]),
    };
}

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
