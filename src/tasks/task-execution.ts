// SPDX-License-Identifier: LGPL-2.1-or-later

import type cockpit from "cockpit";
import type { TaskTimer } from "./task-storage.js";

export const systemd = "org.freedesktop.systemd1";
export const root = "/org/freedesktop/systemd1";
export const manager = systemd + ".Manager";
export const properties = "org.freedesktop.DBus.Properties";
const unitKeys = ["ActiveState", "SubState"];
const serviceKeys = ["Result", "ExecMainCode", "ExecMainStatus"];
const keys = [...unitKeys, ...serviceKeys];
// A pending read has a null value; explicit undefined blocks reuse across runs.
type Properties = Record<string, cockpit.Variant | { v: null } | undefined>;
export type Status = "idle" | "running" | "stopping" | "stopped" | "completed" | "failed" | "unknown";

export function timestamp(value: unknown) {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function canRun(value: Status | undefined) {
    return value === "idle" || value === "completed" || value === "failed" || value === "stopped";
}

// Keep starts, saves and deletions mutually exclusive even during asynchronous verification.
const changing = new Set<string>();

export async function withTaskChange<T>(id: string, operation: () => Promise<T>) {
    if (changing.has(id))
        throw Object.assign(new Error("Task change already in progress"), { problem: "task-busy" });
    changing.add(id);
    try {
        return await operation();
    } finally {
        changing.delete(id);
    }
}

interface Unit {
    id?: string;
    props: Properties | null;
    value: Status;
    running: boolean;
    stop?: { done: boolean; observed: boolean };
}

function status(props: Properties): Status {
    switch (props.ActiveState?.v) {
    case "activating":
        return "running";
    case "deactivating":
        return "stopping";
    case "failed":
        return "failed";
    case "inactive":
        if (keys.some(key => props[key]?.v === null))
            return "unknown";
        // A freshly loaded oneshot also reports success, but has no CLD_EXITED.
        if (props.SubState?.v === "dead" && props.Result?.v === "success" &&
            props.ExecMainCode?.v === 1 && props.ExecMainStatus?.v === 0)
            return "completed";
        return "idle";
    default:
        return "unknown";
    }
}

export function subscribeManager(bus: cockpit.DBusClient) {
    return bus.call(root, manager, "Subscribe", []).catch(error => {
        if (error.name !== systemd + ".AlreadySubscribed" && error.name !== "org.freedesktop.DBus.Error.FileExists")
            throw error;
    });
}

export function unitJob(bus: cockpit.DBusClient, name: string, method: "StartUnit" | "StopUnit",
    mode: "fail" | "replace" = "fail", pendingJobs?: Set<() => void>) {
    let cleanup: () => void;
    return new Promise<string>((resolve, reject) => {
        let path: string | undefined;
        // A fast job can finish before the method reply identifies its job.
        const early = new Map<string, string>();
        const match = { path: root, interface: manager, member: "JobRemoved" };
        const subscription = bus.subscribe(match, (_p, _i, _s, [, object, unit, result]) => {
            if (unit !== name || typeof object !== "string" || typeof result !== "string")
                return;
            if (!path)
                early.set(object, result);
            else if (path === object)
                resolve(result);
        });
        const cancel = () => reject(new Error("Task monitoring closed"));
        if (pendingJobs)
            pendingJobs.add(cancel);
        else
            bus.addEventListener("close", cancel);
        // A standalone job has no monitor to close if the job signal is lost.
        const timeout = pendingJobs ? undefined : setTimeout(() => reject(new Error("Timer job timed out")), 30000);
        cleanup = () => {
            clearTimeout(timeout);
            if (pendingJobs)
                pendingJobs.delete(cancel);
            else
                bus.removeEventListener("close", cancel);
            subscription.remove();
        };
        bus.call(root, manager, method, [name, mode]).then(([object]) => {
            if (typeof object !== "string" || !object)
                throw new Error("Missing systemd job path");
            path = object;
            const result = early.get(path);
            if (result)
                resolve(result);
            early.clear();
        })
                .catch(reject);
    }).finally(() => cleanup?.());
}

interface TimerEntry {
    id: string;
    value?: TaskTimer | undefined;
    reading?: boolean;
    forgotten?: boolean;
    dirty?: boolean;
}

export function monitorTasks(bus: cockpit.DBusClient, update: (id: string, value: Status) => void, schedules?: {
    inspect: (id: string) => Promise<TaskTimer>;
    update: (id: string, timer: TaskTimer | undefined) => void;
}) {
    const units = new Map<string, Unit>();
    const paths = new Map<string, string>();
    const pendingJobs = new Set<() => void>();
    let active = true;

    const timers = new Map<string, TimerEntry>();

    async function refreshTimer(entry: TimerEntry) {
        if (!active || !schedules || entry.forgotten)
            return;
        if (entry.reading) {
            entry.dirty = true;
            return;
        }
        entry.reading = true;
        do {
            entry.dirty = false;
            const value = await schedules.inspect(entry.id).catch(() => undefined);
            if (!active || entry.forgotten)
                return;
            if (!entry.dirty) {
                entry.value = value;
                schedules.update(entry.id, value);
            }
        } while (entry.dirty);
        entry.reading = false;
    }

    async function refreshTimers() {
        const entries = Array.from(timers.values());
        for (let i = 0; i < entries.length; i += 8) {
            if (!active)
                return;
            await Promise.all(entries.slice(i, i + 8).map(refreshTimer));
        }
    }

    const filesChanged = schedules && bus.subscribe({ path: root, interface: manager, member: "UnitFilesChanged" }, refreshTimers);
    const reloading = schedules && bus.subscribe({ path: root, interface: manager, member: "Reloading" }, (_p, _i, _s, [busy]) => {
        if (busy === false)
            return refreshTimers();
    });

    function timerChanged(entry: TimerEntry, iface: unknown, fields: Properties, invalidated: unknown) {
        const runtime = iface === systemd + ".Timer" ? ["NextElapseUSecRealtime"] : [...unitKeys, "UnitFileState"];
        const config = iface === systemd + ".Timer"
            ? ["Unit", "TimersCalendar", "TimersMonotonic", "Persistent", "OnClockChange", "OnTimezoneChange", "DeferReactivation"]
            : ["LoadState", "NeedDaemonReload", "FragmentPath", "DropInPaths", "Id"];
        const relevant = [...runtime, ...config];
        const missing = Array.isArray(invalidated) && invalidated.some(key => relevant.includes(key));
        if (!missing && !relevant.some(key => key in fields))
            return;
        const timer = entry.value;
        if (missing || !timer || entry.reading || config.some(key => key in fields))
            return refreshTimer(entry);

        // Ordinary state and deadline changes need no file reads.
        const next = { ...timer };
        for (const key of runtime) {
            if (!(key in fields))
                continue;
            const value = fields[key]?.v;
            if (key === "NextElapseUSecRealtime")
                next.nextElapseUSecRealtime = timestamp(value);
            else if (typeof value !== "string")
                return refreshTimer(entry);
            else if (key === "ActiveState")
                next.activeState = value;
            else if (key === "SubState")
                next.subState = value;
            else
                next.unitFileState = value;
        }
        entry.value = next;
        schedules?.update(entry.id, next);
    }

    function notify(unit: Unit) {
        if (active && unit.id)
            update(unit.id, unit.stop ? (unit.stop.done ? "stopped" : "stopping") : unit.value);
    }

    function merge(...sources: (Properties | null)[]) {
        const props: Properties = {};
        for (const source of sources) {
            for (const key of keys) {
                if (source === null || key in source)
                    props[key] = source?.[key];
            }
        }
        return props;
    }

    function publish(path: string, props: Properties) {
        const previous = units.get(path);
        if (props.ActiveState?.v === "activating" && !previous?.running) {
            if (previous)
                delete previous.stop;
            for (const key of serviceKeys)
                props[key] = undefined;
        }
        const value = status(props);
        if (previous?.stop && value === "stopping")
            previous.stop.observed = true;
        // A successful stop job doesn't explain an rsync error other than interruption (20).
        const exit = props.ExecMainStatus?.v;
        const transferError = props.Result?.v === "exit-code" && typeof exit === "number" && exit > 0 && exit !== 20;
        const clearStop = previous?.stop && (value === "completed" ||
            (value === "failed" && (!previous.stop.observed || transferError)));
        if (clearStop)
            delete previous.stop;
        // An invalidated ActiveState hides the status but does not end the run.
        const running = props.ActiveState?.v === null ? previous?.running ?? false : value === "running";
        const unit = { ...previous, props, value, running };
        units.set(path, unit);
        if (previous?.value !== value || clearStop)
            notify(unit);
    }

    const changes = bus.subscribe({
        path_namespace: root + "/unit", interface: properties, member: "PropertiesChanged",
    }, async (path, _iface, _signal, [iface, changed, invalidated]) => {
        if (!active || !path.startsWith(root + "/unit/cockpit_2drsync_2d"))
            return;
        const fields = changed as Properties;
        if (path.endsWith("_2etimer")) {
            const entry = timers.get(path);
            if (entry && (iface === systemd + ".Unit" || iface === systemd + ".Timer"))
                return timerChanged(entry, iface, fields, invalidated);
            return;
        }
        if (iface !== systemd + ".Unit" && iface !== systemd + ".Service")
            return;
        const relevant = iface === systemd + ".Unit" ? unitKeys : serviceKeys;
        const missing = relevant.filter(key => Array.isArray(invalidated) && invalidated.includes(key) && !(key in fields));
        if (!missing.length && !relevant.some(key => key in fields))
            return;
        const previous = units.get(path);
        const props = merge(previous ? previous.props : {}, fields);
        const pending = { v: null };
        for (const key of missing)
            props[key] = pending;
        publish(path, props);
        if (!missing.length)
            return;
        let fresh: unknown;
        try {
            [fresh] = await bus.call(path, properties, "GetAll", [iface]);
        } catch (error) {
            if (active && units.get(path)?.props)
                console.warn("Could not refresh systemd task status", error);
            return;
        }
        // Only fill gaps still owned by this read, even if another interface changed.
        const current = units.get(path)?.props;
        if (!active || !current || !fresh || !missing.some(key => current[key] === pending))
            return;
        for (const key of missing) {
            if (current[key] === pending)
                current[key] = (fresh as Properties)[key] ?? pending;
        }
        publish(path, current);
    });
    const removed = bus.subscribe({ path: root, interface: manager, member: "UnitRemoved" }, (_p, _i, _s, [, path]) => {
        // Inactive timers are routinely garbage collected. Loading them here would cause a loop.
        const timer = typeof path === "string" && timers.get(path);
        if (timer && !timer.reading && timer.value?.activeState === "active")
            return refreshTimer(timer);
        const unit = typeof path === "string" && units.get(path);
        if (!active || !unit)
            return;
        // Keep observed outcomes, never infer success from disappearance.
        unit.props = null;
        unit.running = false;
        if (unit.value === "running" || unit.value === "stopping") {
            unit.value = "unknown";
            notify(unit);
        }
    });

    function disconnected() {
        if (!active)
            return;
        active = false;
        pendingJobs.forEach(cancel => cancel());
        for (const { id } of timers.values())
            schedules?.update(id, undefined);
        for (const { id } of units.values()) {
            if (id)
                update(id, "unknown");
        }
    }
    bus.addEventListener("close", disconnected);
    const ready = subscribeManager(bus).catch(disconnected);

    return {
        ready,
        verified({ task, object, unit, service }: { task: { id: string }; object: string; unit: Properties; service: Properties }) {
            if (!active)
                return;
            // Rediscovery must preserve pending stop jobs and observed outcomes.
            if (paths.has(task.id))
                return;
            // Signals can arrive while discovery is still verifying the service.
            let current = units.get(object);
            if (current?.props !== null) {
                const props = merge(unit, service, current?.props ?? {});
                const value = status(props);
                current = { props, value, running: value === "running" || current?.running === true };
                units.set(object, current);
            }
            current.id = task.id;
            paths.set(task.id, object);
            update(task.id, current.value);
            if (schedules) {
                const entry = { id: task.id };
                timers.set(object.replace(/_2eservice$/, "_2etimer"), entry);
                return refreshTimer(entry);
            }
        },
        forget(id: string) {
            const path = paths.get(id);
            if (path) {
                const timerPath = path.replace(/_2eservice$/, "_2etimer");
                const entry = timers.get(timerPath);
                if (entry)
                    entry.forgotten = true;
                timers.delete(timerPath);
                units.delete(path);
                paths.delete(id);
            }
        },
        async start(id: string, verify: (bus: cockpit.DBusClient) => Promise<void>) {
            const path = paths.get(id);
            const available = () => {
                const unit = path && units.get(path);
                return active && unit && (unit.stop ? unit.stop.done : canRun(unit.value));
            };
            if (!available())
                throw new Error("Task is not available");
            return withTaskChange(id, async () => {
                await verify(bus);
                if (!available())
                    throw new Error("Task is not available");
                const result = await unitJob(bus, `cockpit-rsync-${id}.service`, "StartUnit", "fail", pendingJobs);
                if (result !== "done" && !(result === "canceled" && path && units.get(path)?.stop))
                    throw new Error(`Start job ${result}`);
            });
        },
        async stop(id: string) {
            const path = paths.get(id);
            const unit = path && units.get(path);
            if (!active || !path || !unit || unit.value !== "running" || unit.stop)
                throw new Error("Task is not running");
            const stop = { done: false, observed: false };
            unit.stop = stop;
            notify(unit);
            try {
                const result = await unitJob(bus, `cockpit-rsync-${id}.service`, "StopUnit", "replace", pendingJobs);
                if (result !== "done")
                    throw new Error(`Stop job ${result}`);
                stop.done = true;
            } finally {
                const current = units.get(path);
                if (current?.stop === stop) {
                    if (!stop.done)
                        delete current.stop;
                    notify(current);
                }
            }
        },
        close() {
            active = false;
            pendingJobs.forEach(cancel => cancel());
            bus.removeEventListener("close", disconnected);
            changes.remove();
            removed.remove();
            filesChanged?.remove();
            reloading?.remove();
            // The underlying connection can be shared; don't call Manager.Unsubscribe.
            bus.close();
        },
    };
}
