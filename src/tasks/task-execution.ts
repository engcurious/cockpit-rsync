// SPDX-License-Identifier: LGPL-2.1-or-later

import type cockpit from "cockpit";

export const systemd = "org.freedesktop.systemd1";
const root = "/org/freedesktop/systemd1";
const manager = systemd + ".Manager";
const properties = "org.freedesktop.DBus.Properties";
const unitKeys = ["ActiveState", "SubState"];
const serviceKeys = ["Result", "ExecMainCode", "ExecMainStatus"];
const keys = [...unitKeys, ...serviceKeys];
// A pending read has a null value; explicit undefined blocks reuse across runs.
type Properties = Record<string, cockpit.Variant | { v: null } | undefined>;
export type Status = "idle" | "running" | "stopping" | "completed" | "failed" | "unknown";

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

export function monitorTasks(bus: cockpit.DBusClient, update: (id: string, value: Status) => void) {
    const units = new Map<string, { id?: string; props: Properties | null; value: Status; running: boolean }>();
    let active = true;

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
            for (const key of serviceKeys)
                props[key] = undefined;
        }
        const value = status(props);
        // An invalidated ActiveState hides the status but does not end the run.
        const running = props.ActiveState?.v === null ? previous?.running ?? false : value === "running";
        units.set(path, { ...previous, props, value, running });
        if (previous?.id && previous.value !== value)
            update(previous.id, value);
    }

    const changes = bus.subscribe({
        path_namespace: root + "/unit", interface: properties, member: "PropertiesChanged",
    }, async (path, _iface, _signal, [iface, changed, invalidated]) => {
        if (!active || !path.startsWith(root + "/unit/cockpit_2drsync_2d") ||
            (iface !== systemd + ".Unit" && iface !== systemd + ".Service"))
            return;
        const fields = changed as Properties;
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
        const unit = typeof path === "string" && units.get(path);
        if (!active || !unit)
            return;
        // Keep observed outcomes, never infer success from disappearance.
        unit.props = null;
        unit.running = false;
        if (unit.value === "running" || unit.value === "stopping") {
            unit.value = "unknown";
            if (unit.id)
                update(unit.id, unit.value);
        }
    });

    function disconnected() {
        if (!active)
            return;
        active = false;
        for (const { id } of units.values()) {
            if (id)
                update(id, "unknown");
        }
    }
    bus.addEventListener("close", disconnected);
    const ready = bus.call(root, manager, "Subscribe", []).catch(error => {
        if (error.name !== systemd + ".AlreadySubscribed" && error.name !== "org.freedesktop.DBus.Error.FileExists")
            disconnected();
    });

    return {
        ready,
        verified({ task, object, unit, service }: { task: { id: string }; object: string; unit: Properties; service: Properties }) {
            if (!active)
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
            update(task.id, current.value);
        },
        close() {
            active = false;
            bus.removeEventListener("close", disconnected);
            changes.remove();
            removed.remove();
            // The underlying connection can be shared; don't call Manager.Unsubscribe.
            bus.close();
        },
    };
}
