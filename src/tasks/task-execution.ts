// SPDX-License-Identifier: LGPL-2.1-or-later

import type cockpit from "cockpit";

export const systemd = "org.freedesktop.systemd1";
const root = "/org/freedesktop/systemd1";
const manager = systemd + ".Manager";
type Properties = Record<string, cockpit.Variant>;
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
    const units = new Map<string, { id?: string; props: Properties | null; value: Status }>();
    let active = true;

    function merge(...sources: Properties[]) {
        const props: Properties = {};
        for (const source of sources) {
            for (const key of ["ActiveState", "SubState", "Result", "ExecMainCode", "ExecMainStatus"]) {
                if (source[key])
                    props[key] = source[key];
            }
        }
        return props;
    }

    const changes = bus.subscribe({
        path_namespace: root + "/unit", interface: "org.freedesktop.DBus.Properties", member: "PropertiesChanged",
    }, (path, _iface, _signal, [iface, changed]) => {
        if (!active || !path.startsWith(root + "/unit/cockpit_2drsync_2d") ||
            (iface !== systemd + ".Unit" && iface !== systemd + ".Service"))
            return;
        const previous = units.get(path);
        const fields = changed as Properties;
        const props = merge(previous?.props ?? {}, fields);
        if (fields.ActiveState?.v === "activating" && previous?.value !== "running")
            delete props.ExecMainCode;
        const value = status(props);
        units.set(path, { ...previous, props, value });
        if (previous?.id && previous.value !== value)
            update(previous.id, value);
    });
    const removed = bus.subscribe({ path: root, interface: manager, member: "UnitRemoved" }, (_p, _i, _s, [, path]) => {
        const unit = typeof path === "string" && units.get(path);
        if (!active || !unit)
            return;
        // Keep observed outcomes, never infer success from disappearance.
        unit.props = null;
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
            if (!current || (current.props && !current.props.ActiveState)) {
                const props = merge(unit, service, current?.props ?? {});
                current = { props, value: status(props) };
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
