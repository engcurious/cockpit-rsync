// SPDX-License-Identifier: LGPL-2.1-or-later

import cockpit from "cockpit";
import { fsinfo } from "cockpit/fsinfo";

import { isValidCreated, reconstructTask, serializeTask, taskFormat, taskMarker, type Task } from "./tasks.js";

const systemd = "org.freedesktop.systemd1";
const manager = systemd + ".Manager";
const root = "/org/freedesktop/systemd1";
const properties = "org.freedesktop.DBus.Properties";
const filename = /^cockpit-rsync-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.service$/;
const timeoutPolicy = "/usr/lib/systemd/user/service.d/10-timeout-abort.conf";

export type SavedTask = Task & { id: string; readonly created: string };
export type UnverifiedTask = { id: string; error: string; severity: "warning" | "danger"; name?: string };
export type SaveTaskResult = SavedTask | UnverifiedTask;

class VerificationError extends Error {
    details: Omit<UnverifiedTask, "id" | "error">;

    constructor(message: string, details: VerificationError["details"] = { severity: "danger" }) {
        super(message);
        this.details = details;
    }
}

function unverified(id: string, error: unknown): UnverifiedTask {
    if (error instanceof VerificationError)
        return { id, error: error.message, ...error.details };
    return { id, severity: "danger", error: cockpit.gettext("Could not verify the service. Check the service file and its permissions.") };
}

function taskError(problem: "invalid-task" | "unsupported-task" | "not-found" | "change-conflict" | "task-busy", message: string) {
    return Object.assign(new Error(message), { problem });
}

function checkId(id: string) {
    if (typeof id !== "string" || !filename.test(`cockpit-rsync-${id}.service`))
        throw taskError("invalid-task", "Invalid task ID");
}

function checkTag(tag: cockpit.FileTag | undefined): asserts tag is cockpit.FileTag {
    if (typeof tag !== "string" || !tag || tag === "-" || /\s/.test(tag))
        throw taskError("invalid-task", "Invalid task file tag");
}

async function validateDirectories(task: Task) {
    // '/.' requires a directory. Keep resolved names only for overlap checks, never for rsync.
    const paths = [task.destination, ...task.sources].map(path => path + "/.");
    let output: Uint8Array;
    try {
        output = await cockpit.spawn(["realpath", "-ez", "--", ...paths], { binary: true, err: "message" });
    } catch (error) {
        const hint = cockpit.gettext("Check that all source and destination folders exist and are accessible. $0");
        throw taskError("invalid-task", cockpit.format(hint, String(error)));
    }
    const [destination, ...sources] = new TextDecoder("utf-8", { fatal: true }).decode(output)
            .slice(0, -1)
            .split("\0")
            .map(path => path === "/" ? path : path + "/");
    if (sources.some(source => source.startsWith(destination) || destination.startsWith(source)))
        throw taskError("invalid-task", cockpit.gettext("Source and destination directories must not overlap."));
}

async function taskStorage(bus: cockpit.DBusClient) {
    const [config, user, [unitPath]] = await Promise.all([
        cockpit.spawn(["systemd-path", "user-configuration"], { err: "message" }),
        cockpit.user(),
        bus.call(root, properties, "Get", [manager, "UnitPath"]),
    ]);
    // Avoid a literal block-comment opener in the regex for xgettext's C scanner.
    const directory = config.replace(/[/]*\n$/, "") + "/systemd/user";
    const paths = (unitPath as cockpit.Variant).v;
    if (!directory.startsWith("/") || !Array.isArray(paths) || !paths.includes(directory))
        throw new Error("User configuration directory is not in the systemd unit search path");
    const resolved = await cockpit.spawn(["realpath", "-m", "--", directory], { err: "message" });
    if (resolved !== directory + "\n")
        throw new Error("Unexpected systemd configuration directory");

    let policy: Promise<void> | undefined;
    return {
        bus,
        directory,
        uid: user.id,
        checkPolicy(refresh: boolean) {
            if (refresh || !policy)
                policy = checkTimeoutPolicy();
            return policy;
        },
    };
}

async function checkMetadata(path: string, type: string, uid: number) {
    const info = await fsinfo(path, ["type", "uid", "mode"], { follow: false });
    if (info.type !== type || info.uid !== uid || info.mode === undefined || (info.mode & 0o022))
        throw new VerificationError(cockpit.gettext("The file type, owner or permissions are unsafe."));
}

async function readFile(path: string, uid: number) {
    await checkMetadata(path, "reg", uid);
    const file = cockpit.file(path, { binary: true, max_read_size: 1024 * 1024 });
    try {
        // Cockpit resolves read() with two arguments; awaiting it directly loses the tag.
        const { bytes, tag } = await file.read().then((bytes, tag?: cockpit.FileTag) => ({ bytes, tag }));
        if (!bytes)
            throw taskError("not-found", `Missing file: ${path}`);
        const content = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        return { content, tag };
    } finally {
        file.close();
    }
}

async function checkTimeoutPolicy() {
    // A missing drop-in makes the service unverifiable, not a missing task.
    const { content } = await readFile(timeoutPolicy, 0).catch(error => {
        throw taskError("unsupported-task", errorMessage(error));
    });
    const lines = content.split("\n").filter(line => line && !line.startsWith("#"));
    if (lines.join("\n") !== "[Service]\nTimeoutStopFailureMode=abort")
        throw new VerificationError(cockpit.gettext("The systemd timeout policy is not supported."), { severity: "warning" });
}

async function readTask(storage: Awaited<ReturnType<typeof taskStorage>>, id: string, expected?: { content?: string; tag?: string }) {
    const name = `cockpit-rsync-${id}.service`;
    const path = `${storage.directory}/${name}`;
    const { content, tag } = await readFile(path, storage.uid);
    if ((expected?.tag !== undefined && tag !== expected.tag) ||
        (expected?.content !== undefined && content !== expected.content))
        throw taskError("change-conflict", "Task changed since it was opened");
    const [marker, timestamp] = content.split("\n", 2);
    const format = marker.slice(taskMarker.length);
    if (!marker.startsWith(taskMarker) || !/^\d+$/.test(format))
        throw new VerificationError(cockpit.gettext("The cockpit-rsync format marker is missing or invalid."));
    if (format !== taskFormat) {
        const message = cockpit.gettext("This task uses format $0. Cockpit supports format $1. Recreate the task to manage it in Cockpit.");
        throw new VerificationError(cockpit.format(message, format, taskFormat), { severity: "warning" });
    }
    const created = timestamp?.match(/^# Created: (.*)$/)?.[1];
    if (!created || !isValidCreated(created))
        throw new VerificationError(cockpit.gettext("The creation timestamp is missing or invalid."));

    const [object] = await storage.bus.call(root, manager, "LoadUnit", [name]);
    if (typeof object !== "string")
        throw new Error("Invalid systemd unit path");
    const [unit, service] = await Promise.all(["Unit", "Service"].map(async iface => {
        const [values] = await storage.bus.call(object, properties, "GetAll", [systemd + "." + iface]);
        return values as Record<string, cockpit.Variant>;
    }));
    if (unit.Id.v !== name || unit.FragmentPath.v !== path || unit.LoadState.v !== "loaded")
        throw new Error("Unexpected systemd service location or load state");
    if (unit.NeedDaemonReload.v !== false)
        throw new VerificationError(cockpit.gettext("The loaded systemd configuration is out of date."));
    const overrides = unit.DropInPaths.v;
    if (!Array.isArray(overrides))
        throw new Error("Invalid systemd overrides");
    if (overrides.some(file => file !== timeoutPolicy))
        throw new VerificationError(cockpit.gettext("The service has unsupported systemd overrides."), { severity: "warning" });
    if (overrides.length)
        await storage.checkPolicy(expected?.content !== undefined);

    const Description = unit.Description.v;
    const Type = service.Type.v;
    if (typeof Description !== "string" || typeof Type !== "string")
        throw new Error("Invalid systemd service properties");
    const task = reconstructTask({ Description, Type, ExecStartEx: service.ExecStartEx.v });
    if (serializeTask(task, created) !== content)
        throw new VerificationError(cockpit.gettext("The service differs from the configuration generated by cockpit-rsync. Editing could discard settings."),
                                    { severity: "warning", name: task.name });
    return { task: { id, created, ...task }, tag, object, unit, service };
}

function errorMessage(error: unknown) {
    const message = error && typeof error === "object" && "message" in error ? error.message : error;
    return cockpit.message(String(message));
}

type OnVerified = (snapshot: Awaited<ReturnType<typeof readTask>>) => void;

async function readInactive(storage: Awaited<ReturnType<typeof taskStorage>>, id: string,
    expected?: { tag?: cockpit.FileTag; content?: string }, onVerified?: OnVerified) {
    let snapshot;
    try {
        await checkMetadata(storage.directory, "dir", storage.uid);
        snapshot = await readTask(storage, id, expected);
        checkTag(snapshot.tag);
    } catch (error) {
        if (error && typeof error === "object" && "problem" in error &&
            (error.problem === "not-found" || error.problem === "change-conflict"))
            throw error;
        throw taskError("unsupported-task", errorMessage(error));
    }
    const { task, tag, unit } = snapshot;
    const state = unit.ActiveState?.v;
    if ((state !== "inactive" && state !== "failed") || (Array.isArray(unit.Job?.v) && unit.Job.v[0] !== 0))
        throw taskError("task-busy", "Task is not inactive");
    onVerified?.(snapshot);
    return { task, tag };
}

export async function verifyStart(bus: cockpit.DBusClient, task: SavedTask) {
    checkId(task.id);
    const content = serializeTask(task, task.created);
    await validateDirectories(task);
    await readInactive(await taskStorage(bus), task.id, { content });
}

export async function loadTask(id: string, onVerified?: OnVerified) {
    checkId(id);
    const bus = cockpit.dbus(systemd, { bus: "session" });
    try {
        return await readInactive(await taskStorage(bus), id, undefined, onVerified);
    } finally {
        bus.close();
    }
}

export async function createTask(task: Task): Promise<SaveTaskResult> {
    return saveTask(task, crypto.randomUUID(), "-");
}

export async function updateTask(id: string, tag: cockpit.FileTag, task: Task): Promise<SaveTaskResult> {
    checkId(id);
    checkTag(tag);
    return saveTask(task, id, tag);
}

async function saveTask(task: Task, id: string, tag: cockpit.FileTag): Promise<SaveTaskResult> {
    const bus = cockpit.dbus(systemd, { bus: "session" });
    try {
        const storage = await taskStorage(bus);
        const { directory, uid } = storage;
        await validateDirectories(task);
        const created = tag === "-"
            ? (await cockpit.spawn(["date", "-u", "+%Y-%m-%dT%H:%M:%SZ"], { err: "message" })).trim()
            : (await readInactive(storage, id, { tag })).task.created;
        let content: string;
        try {
            content = serializeTask(task, created);
        } catch (error) {
            throw taskError("invalid-task", errorMessage(error));
        }
        if (tag === "-") {
            await cockpit.spawn(["mkdir", "-p", "--", directory], { err: "message" });
            await checkMetadata(directory, "dir", uid);
        }
        const file = cockpit.file(`${directory}/cockpit-rsync-${id}.service`);
        try {
            await file.replace(content, tag);
        } finally {
            file.close();
        }
        // Publication succeeded. Report the ID even if systemd cannot verify it; do not retry.
        try {
            // Manager.Reload replies only after the user manager has finished reloading.
            if (tag !== "-")
                await bus.call(root, manager, "Reload", []);
            return (await readTask(storage, id, { content })).task;
        } catch (error) {
            return unverified(id, error);
        }
    } finally {
        bus.close();
    }
}

export async function listTasks(onVerified?: OnVerified): Promise<SaveTaskResult[]> {
    const bus = cockpit.dbus(systemd, { bus: "session" });
    try {
        const storage = await taskStorage(bus);
        const { directory, uid } = storage;
        const [files] = await bus.call(root, manager, "ListUnitFilesByPatterns", [[], ["cockpit-rsync-*.service"]]);
        const tasks: (SavedTask | UnverifiedTask)[] = [];
        for (const [path] of files as [string, string][]) {
            if (!path.startsWith(directory + "/"))
                continue;
            const match = filename.exec(path.slice(directory.length + 1));
            if (!match)
                continue;
            if (!tasks.length)
                await checkMetadata(directory, "dir", uid);
            let snapshot;
            try {
                snapshot = await readTask(storage, match[1]);
            } catch (error) {
                tasks.push(unverified(match[1], error));
                continue;
            }
            tasks.push(snapshot.task);
            onVerified?.(snapshot);
        }
        return tasks;
    } finally {
        bus.close();
    }
}
