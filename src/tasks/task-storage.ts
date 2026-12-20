// SPDX-License-Identifier: LGPL-2.1-or-later

import cockpit from "cockpit";
import { fsinfo } from "cockpit/fsinfo";

import { reconstructTask, serializeTask, taskMarker, type Task } from "./tasks.js";

const systemd = "org.freedesktop.systemd1";
const manager = systemd + ".Manager";
const root = "/org/freedesktop/systemd1";
const properties = "org.freedesktop.DBus.Properties";
const filename = /^cockpit-rsync-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.service$/;
const timeoutPolicy = "/usr/lib/systemd/user/service.d/10-timeout-abort.conf";

type SavedTask = Task & { id: string };
type UnverifiedTask = { id: string; error: string };
export type SaveTaskResult = SavedTask | UnverifiedTask;

function taskError(problem: "invalid-task" | "unsupported-task" | "not-found" | "change-conflict", message: string) {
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
        throw new Error(cockpit.format(hint, String(error)));
    }
    const [destination, ...sources] = new TextDecoder("utf-8", { fatal: true }).decode(output)
            .slice(0, -1)
            .split("\0")
            .map(path => path === "/" ? path : path + "/");
    if (sources.some(source => source.startsWith(destination) || destination.startsWith(source)))
        throw new Error(cockpit.gettext("Source and destination directories must not overlap."));
}

async function taskStorage(bus: cockpit.DBusClient) {
    const [config, user, [unitPath]] = await Promise.all([
        cockpit.spawn(["systemd-path", "user-configuration"], { err: "message" }),
        cockpit.user(),
        bus.call(root, properties, "Get", [manager, "UnitPath"]),
    ]);
    const directory = config.replace(/\/*\n$/, "") + "/systemd/user";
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
        throw new Error(`Unsafe systemd ${type}: ${path}`);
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
        throw new Error("Unsupported systemd timeout policy");
}

async function readTask(storage: Awaited<ReturnType<typeof taskStorage>>, id: string, expected?: { content?: string; tag?: string }) {
    const name = `cockpit-rsync-${id}.service`;
    const path = `${storage.directory}/${name}`;
    const { content, tag } = await readFile(path, storage.uid);
    if (expected?.tag !== undefined && tag !== expected.tag)
        throw taskError("change-conflict", "Task changed since it was opened");
    if (expected?.content !== undefined && content !== expected.content)
        throw new Error("Service changed during save");
    if (!content.startsWith(taskMarker))
        throw new Error("Not a managed cockpit-rsync service");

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
        throw new Error("Systemd configuration needs reloading");
    const overrides = unit.DropInPaths.v;
    if (!Array.isArray(overrides) || overrides.some(file => file !== timeoutPolicy))
        throw new Error("Unsupported systemd overrides");
    if (overrides.length)
        await storage.checkPolicy(expected?.content !== undefined);

    const Description = unit.Description.v;
    const Type = service.Type.v;
    if (typeof Description !== "string" || typeof Type !== "string")
        throw new Error("Invalid systemd service properties");
    const task = reconstructTask({ Description, Type, ExecStartEx: service.ExecStartEx.v });
    if (serializeTask(task) !== content)
        throw new Error("Service definition differs from the supported task format");
    return { task: { id, ...task }, tag };
}

function errorMessage(error: unknown) {
    const message = error && typeof error === "object" && "message" in error ? error.message : error;
    return cockpit.message(String(message));
}

async function readForEdit(storage: Awaited<ReturnType<typeof taskStorage>>, id: string, expected?: { tag: cockpit.FileTag }) {
    try {
        await checkMetadata(storage.directory, "dir", storage.uid);
        const { task, tag } = await readTask(storage, id, expected);
        checkTag(tag);
        return { task, tag };
    } catch (error) {
        if (error && typeof error === "object" && "problem" in error &&
            (error.problem === "not-found" || error.problem === "change-conflict"))
            throw error;
        throw taskError("unsupported-task", errorMessage(error));
    }
}

export async function loadTask(id: string) {
    checkId(id);
    const bus = cockpit.dbus(systemd, { bus: "session" });
    try {
        return await readForEdit(await taskStorage(bus), id);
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
    let content: string;
    try {
        content = serializeTask(task);
        await validateDirectories(task);
    } catch (error) {
        throw taskError("invalid-task", errorMessage(error));
    }
    const bus = cockpit.dbus(systemd, { bus: "session" });
    try {
        const storage = await taskStorage(bus);
        const { directory, uid } = storage;
        if (tag === "-") {
            await cockpit.spawn(["mkdir", "-p", "--", directory], { err: "message" });
            await checkMetadata(directory, "dir", uid);
        } else {
            await readForEdit(storage, id, { tag });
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
            return { id, error: errorMessage(error) };
        }
    } finally {
        bus.close();
    }
}

export async function listTasks(): Promise<(SavedTask | UnverifiedTask)[]> {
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
            try {
                tasks.push((await readTask(storage, match[1])).task);
            } catch (error) {
                tasks.push({ id: match[1], error: errorMessage(error) });
            }
        }
        return tasks;
    } finally {
        bus.close();
    }
}
