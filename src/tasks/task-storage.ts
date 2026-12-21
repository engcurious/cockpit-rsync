// SPDX-License-Identifier: LGPL-2.1-or-later

import cockpit from "cockpit";
import { fsinfo } from "cockpit/fsinfo";

import { manager, properties, root, systemd, timestamp, withTaskChange } from "./task-execution.js";
import { isValidCreated, reconstructTask, serializeTask, serviceFilename, taskFormat, taskMarker, type Task } from "./tasks.js";
import { matchesTimerCalendar, parseTimer, serializeTimer, timerName, type Schedule } from "./timers.js";

const maxReadSize = 1024 * 1024;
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

export function taskError(problem: "invalid-task" | "unsupported-task" | "not-found" | "change-conflict" | "task-busy" | "timer-unverified", message: string) {
    return Object.assign(new Error(message), { problem });
}

export function checkId(id: string) {
    if (typeof id !== "string" || !serviceFilename.test(`cockpit-rsync-${id}.service`))
        throw taskError("invalid-task", "Invalid task ID");
}

export function checkTag(tag: cockpit.FileTag | undefined): asserts tag is cockpit.FileTag {
    if (typeof tag !== "string" || !tag || tag === "-" || /\s/.test(tag))
        throw taskError("invalid-task", "Invalid task file tag");
}

export async function validateDirectories(task: Task) {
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

export type TaskStorage = Awaited<ReturnType<typeof taskStorage>>;

export async function taskStorage(bus: cockpit.DBusClient) {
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
        supportsDeferReactivation: undefined as boolean | undefined,
        checkPolicy(refresh: boolean) {
            if (refresh || !policy)
                policy = checkTimeoutPolicy();
            return policy;
        },
    };
}

async function checkMetadata(path: string, type: string, uid: number) {
    const info = await fsinfo(path, ["type", "uid", "mode", "tag"], { follow: false });
    if (info.type !== type || info.uid !== uid || info.mode === undefined || (info.mode & 0o022))
        throw new VerificationError(cockpit.gettext("The file type, owner or permissions are unsafe."));
    return info;
}

async function readFile(path: string, uid: number) {
    await checkMetadata(path, "reg", uid);
    return readContents(path);
}

async function readContents(path: string) {
    const file = cockpit.file(path, { binary: true, max_read_size: maxReadSize });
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

async function replaceFile(path: string, content: string | null, tag: cockpit.FileTag) {
    const file = cockpit.file(path);
    try {
        return await file.replace(content, tag);
    } finally {
        file.close();
    }
}

export async function loadTimer(storage: TaskStorage, id: string, expected?: { tag: cockpit.FileTag; content?: string }) {
    checkId(id);
    const service = `cockpit-rsync-${id}.service`;
    const name = timerName(service);
    const path = `${storage.directory}/${name}`;
    await checkMetadata(storage.directory, "dir", storage.uid);
    // Only absence at the initial no-follow lookup means Manual.
    const info = await checkMetadata(path, "reg", storage.uid).catch(error => {
        if (error?.problem === "not-found")
            return null;
        throw error;
    });
    if (!info)
        return null;
    if (expected && (expected.tag === "-" || info.tag !== expected.tag))
        throw taskError("change-conflict", "Timer changed since it was opened");

    const { content, tag } = await readContents(path);
    if (tag !== info.tag || (expected?.content !== undefined && expected.content !== content))
        throw taskError("change-conflict", "Timer changed during verification");
    try {
        checkTag(tag);
        return { ...parseTimer(service, { name, content }), tag };
    } catch (error) {
        throw taskError("unsupported-task", errorMessage(error));
    }
}

async function unitProperties(bus: cockpit.DBusClient, object: string, iface: string) {
    const [values] = await bus.call(object, properties, "GetAll", [systemd + "." + iface]);
    return values as Record<string, cockpit.Variant>;
}

async function optionalTimerBoolean(bus: cockpit.DBusClient, object: string, timer: Record<string, cockpit.Variant>, key: string) {
    let value = timer[key];
    if (!(key in timer)) {
        // GetAll can omit inaccessible properties. Only UnknownProperty confirms lack of support.
        try {
            const [result] = await bus.call(object, properties, "Get", [systemd + ".Timer", key]);
            value = result as cockpit.Variant;
        } catch (error) {
            if (error && typeof error === "object" && "name" in error && error.name === "org.freedesktop.DBus.Error.UnknownProperty")
                return null;
            throw error;
        }
    }
    if (typeof value?.v !== "boolean")
        throw taskError("unsupported-task", `Invalid ${key} property`);
    return value.v;
}

function requireNoJob(unit: Record<string, cockpit.Variant>) {
    const job = unit.Job?.v;
    if (!Array.isArray(job) || job[0] !== 0 || job[1] !== "/")
        throw taskError("task-busy", "Cannot confirm that the unit has no pending job");
}

// GetUnit only looks up an existing object. LoadUnit may bring a unit into memory.
export async function unitObject(bus: cockpit.DBusClient, name: string, method: "GetUnit" | "LoadUnit", allowMissing = true) {
    try {
        const [object] = await bus.call(root, manager, method, [name]);
        if (typeof object !== "string" || !object.startsWith(root + "/unit/"))
            throw taskError("unsupported-task", "Invalid systemd unit path");
        return object;
    } catch (error) {
        if (allowMissing && error && typeof error === "object" && "name" in error && error.name === systemd + ".NoSuchUnit")
            return null;
        throw error;
    }
}

export type TaskTimer = Awaited<ReturnType<typeof inspectTimer>>;

export async function inspectTimer(storage: TaskStorage, id: string, activation?: "before" | "after", taskName?: string) {
    const file = await loadTimer(storage, id);
    const service = `cockpit-rsync-${id}.service`;
    const name = timerName(service);
    const { bus, directory } = storage;
    const object = await unitObject(bus, name, "LoadUnit", !file);
    if (!object)
        return null;

    const unit = await unitProperties(bus, object, "Unit");
    const overrides = unit.DropInPaths?.v;
    if (unit.Id?.v !== name || unit.NeedDaemonReload?.v !== false || !Array.isArray(overrides) || overrides.length)
        throw taskError("unsupported-task", "Unexpected timer identity, stale configuration or unsupported overrides");
    if (activation) {
        requireNoJob(unit);
        if (!file && (unit.UnitFileState?.v !== "" || unit.SubState?.v !== "dead"))
            throw taskError("unsupported-task", "Unexpected state for missing timer");
    }
    if (!file && unit.LoadState?.v === "not-found" && unit.FragmentPath?.v === "" && unit.ActiveState?.v === "inactive")
        return null;
    if (!file || unit.LoadState?.v !== "loaded" || unit.FragmentPath?.v !== `${directory}/${name}`)
        throw taskError("unsupported-task", "Unexpected timer location or load state");
    if (file.taskName !== null && (unit.Description?.v !== file.taskName || (taskName !== undefined && file.taskName !== taskName)))
        throw taskError("unsupported-task", "The timer description differs from the managed configuration");

    const timer = await unitProperties(bus, object, "Timer");
    // Cleaning removes the persistent stamp, but cannot reset an in-memory trigger.
    if (activation === "before" && (timer.LastTriggerUSec?.v !== 0 || unit.ActiveState?.v !== "inactive" || unit.SubState?.v !== "dead"))
        throw taskError("task-busy", "Cannot confirm a fresh inactive timer");
    const monotonic = timer.TimersMonotonic?.v;
    if (timer.Unit?.v !== service || timer.Persistent?.v !== true || !Array.isArray(monotonic) || monotonic.length ||
        !matchesTimerCalendar(file.rules, timer.TimersCalendar?.v))
        throw taskError("unsupported-task", "The effective timer differs from the managed configuration");
    for (const key of ["OnClockChange", "OnTimezoneChange"]) {
        if (await optionalTimerBoolean(bus, object, timer, key))
            throw taskError("unsupported-task", `Unsupported timer trigger: ${key}`);
    }
    const effective = await optionalTimerBoolean(bus, object, timer, "DeferReactivation");
    if ((effective ?? false) !== file.deferReactivation)
        throw taskError("unsupported-task", "The effective DeferReactivation setting differs from the managed configuration");

    const activeState = unit.ActiveState?.v;
    const subState = unit.SubState?.v;
    const unitFileState = unit.UnitFileState?.v;
    if (typeof activeState !== "string" || !activeState || typeof subState !== "string" || !subState ||
        typeof unitFileState !== "string" || !unitFileState)
        throw taskError("unsupported-task", "Missing or invalid systemd timer state");
    storage.supportsDeferReactivation = effective !== null;
    return {
        ...file,
        supportsDeferReactivation: storage.supportsDeferReactivation,
        activeState,
        subState,
        unitFileState,
        nextElapseUSecRealtime: timestamp(timer.NextElapseUSecRealtime?.v),
        lastTriggerUSec: timestamp(timer.LastTriggerUSec?.v),
    };
}

export async function checkTimerLinks({ bus, directory, uid }: TaskStorage, name: string, expected: boolean | "absent") {
    // DisableUnitFiles can remove more than just the link created by EnableUnitFiles.
    const wants = `${directory}/timers.target.wants`;
    const link = `${wants}/${name}`;
    const enabled = expected === true;
    const [links] = await bus.call(root, manager, "GetUnitFileLinks", [name, false]).catch(error => {
        // Older managers can return ENOENT before the unit exists. Still check the physical path.
        if (expected === "absent" && error.name === "org.freedesktop.DBus.Error.FileNotFound")
            return [[]];
        throw error;
    });
    if (!Array.isArray(links) || (enabled ? links.length !== 1 || links[0] !== link : links.length !== 0))
        throw taskError("unsupported-task", "Unexpected timer enablement links");
    // No-follow applies to the last component only. Check the directory and the link itself.
    const info = await checkMetadata(wants, "dir", uid)
            .then(() => fsinfo(link, ["type", "target", "uid"], { follow: false }))
            .catch(error => {
                if (error?.problem === "not-found")
                    return null;
                throw error;
            });
    if (enabled ? info?.type !== "lnk" || info.uid !== uid || info.target !== `${directory}/${name}` : info !== null)
        throw taskError("change-conflict", "The timer enablement link changed");
}

// A failed publication may have left the manager with a stale or missing unit.
export async function timerNeedsReload({ bus, directory }: TaskStorage, name: string) {
    const object = await unitObject(bus, name, "GetUnit");
    if (!object)
        return false;
    const unit = await unitProperties(bus, object, "Unit");
    requireNoJob(unit);
    const missing = unit.LoadState?.v === "not-found";
    if (!missing && unit.NeedDaemonReload?.v !== true)
        return false;
    const overrides = unit.DropInPaths?.v;
    if (unit.Id?.v !== name || unit.ActiveState?.v !== "inactive" || unit.SubState?.v !== "dead" ||
        unit.UnitFileState?.v !== (missing ? "" : "disabled") ||
        unit.FragmentPath?.v !== (missing ? "" : `${directory}/${name}`) || !Array.isArray(overrides) || overrides.length)
        throw taskError("unsupported-task", "Cannot safely reload a changed timer");
    return true;
}

type TimerTask = Pick<SavedTask, "id" | "name">;

export async function createTimer(storage: TaskStorage, task: TimerTask, rules: readonly Schedule[], deferReactivation: boolean) {
    return saveTimer(storage, task, "-", rules, deferReactivation);
}

export async function updateTimer(storage: TaskStorage, task: TimerTask, tag: cockpit.FileTag, rules: readonly Schedule[], deferReactivation: boolean) {
    checkTag(tag);
    return saveTimer(storage, task, tag, rules, deferReactivation);
}

export function timerConfiguration(task: TimerTask, rules: readonly Schedule[], deferReactivation: boolean) {
    let timer;
    try {
        timer = serializeTimer(`cockpit-rsync-${task.id}.service`, task.name, rules, deferReactivation);
    } catch (error) {
        throw taskError("invalid-task", errorMessage(error));
    }
    if (!timer)
        throw taskError("invalid-task", "A timer requires at least one schedule");
    // Task names can contain multibyte characters. Check the same byte limit as readContents.
    if (new TextEncoder().encode(timer.content).length > maxReadSize)
        throw taskError("invalid-task", "Timer exceeds the file size limit");

    return timer;
}

async function saveTimer(storage: TaskStorage, task: TimerTask, tag: cockpit.FileTag, rules: readonly Schedule[], deferReactivation: boolean) {
    const { id } = task;
    checkId(id);
    const timer = timerConfiguration(task, rules, deferReactivation);
    const current = await loadTimer(storage, id, { tag });
    if (!current && tag !== "-")
        throw taskError("not-found", "Missing timer");
    const written = await replaceFile(`${storage.directory}/${timer.name}`, timer.content, tag);
    try {
        checkTag(written);
        const result = await loadTimer(storage, id, { tag: written, content: timer.content });
        if (!result)
            throw new Error("Missing timer");
        return result;
    } catch (error) {
        throw taskError("timer-unverified", "Timer was written but could not be verified: " + errorMessage(error));
    }
}

export async function removeTimer(storage: TaskStorage, id: string, tag: cockpit.FileTag) {
    checkId(id);
    checkTag(tag);
    const service = `cockpit-rsync-${id}.service`;
    if (!await loadTimer(storage, id, { tag }))
        return false;
    await replaceFile(`${storage.directory}/${timerName(service)}`, null, tag);
    return true;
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

async function readTask(storage: TaskStorage, id: string, expected?: { content?: string; tag?: string }) {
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
    const [unit, service] = await Promise.all(["Unit", "Service"].map(iface => unitProperties(storage.bus, object, iface)));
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

export function errorMessage(error: unknown) {
    const message = error && typeof error === "object" && "message" in error ? error.message : error;
    return cockpit.message(String(message));
}

type OnVerified = (snapshot: Awaited<ReturnType<typeof readTask>>) => void;

export async function readInactive(storage: TaskStorage, id: string,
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

function checkService({ unit }: Awaited<ReturnType<typeof readTask>>) {
    requireNoJob(unit);
    if (unit.ActiveState?.v !== "inactive")
        throw taskError("task-busy", "Task is not inactive");
}

export async function verifyScheduleTask(storage: TaskStorage, task: SavedTask, checkPaths: boolean, tag?: cockpit.FileTag) {
    const { id } = task;
    const content = serializeTask(task, task.created);
    const original = await readInactive(storage, id, { content, ...(tag !== undefined && { tag }) }, checkService);
    if (checkPaths)
        await validateDirectories(original.task);
    const verifyService = () => readInactive(storage, id, { content, tag: original.tag }, checkService);
    return { serviceTag: original.tag, verifyService };
}

async function missingService(path: string) {
    return fsinfo(path, ["type"], { follow: false }).then(() => false, error => {
        if (error?.problem === "not-found")
            return true;
        throw error;
    });
}

export async function requireNoTimer(storage: TaskStorage, id: string) {
    if (await inspectTimer(storage, id, "after"))
        throw taskError("change-conflict", "Unexpected timer");
    await checkTimerLinks(storage, timerName(`cockpit-rsync-${id}.service`), "absent");
}

export async function removeService(storage: TaskStorage, task: SavedTask, tag: cockpit.FileTag) {
    const { id } = task;
    const { bus, directory, uid } = storage;
    checkId(id);
    checkTag(tag);
    const name = `cockpit-rsync-${id}.service`;
    const path = `${directory}/${name}`;
    await verifyScheduleTask(storage, task, false, tag);
    // The manager and links were checked before re-reading the service. Catch a
    // timer published in the meantime and recheck the service without following links.
    const [info, timer] = await Promise.all([checkMetadata(path, "reg", uid), loadTimer(storage, id)]);
    if (info.tag !== tag || timer)
        throw taskError("change-conflict", "Task changed during verification");

    try {
        await replaceFile(path, null, tag);
        await bus.call(root, manager, "Reload", []);
        if (!await missingService(path))
            throw taskError("change-conflict", "Service file still exists");
        const object = await unitObject(bus, name, "LoadUnit");
        if (object) {
            const unit = await unitProperties(bus, object, "Unit");
            requireNoJob(unit);
            if (unit.Id?.v !== name || unit.LoadState?.v !== "not-found" || unit.FragmentPath?.v !== "" || unit.ActiveState?.v !== "inactive")
                throw taskError("change-conflict", "Service still loaded");
        }
        await requireNoTimer(storage, id);
    } catch (error) {
        // A lost reply can follow a successful unlink. Never retry the write.
        const serviceMissing = await missingService(path).catch(() => undefined);
        throw Object.assign(new Error(errorMessage(error)), error, { serviceMissing });
    }
}

export async function verifyStart(bus: cockpit.DBusClient, task: SavedTask) {
    checkId(task.id);
    const content = serializeTask(task, task.created);
    await validateDirectories(task);
    await readInactive(await taskStorage(bus), task.id, { content });
}

export async function withTaskStorage<T>(operation: (storage: TaskStorage) => Promise<T>) {
    const bus = cockpit.dbus(systemd, { bus: "session" });
    try {
        return await operation(await taskStorage(bus));
    } finally {
        bus.close();
    }
}

export async function loadTask(id: string, onVerified?: OnVerified) {
    checkId(id);
    return withTaskStorage(storage => readInactive(storage, id, undefined, onVerified));
}

export async function loadTaskForEdit(id: string, onVerified?: OnVerified) {
    checkId(id);
    return withTaskStorage(async storage => {
        const service = await readInactive(storage, id, undefined, onVerified);
        try {
            return { ...service, timer: await inspectTimer(storage, id, "after", service.task.name) };
        } catch (error) {
            throw taskError("unsupported-task", errorMessage(error));
        }
    });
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
    return withTaskStorage(async storage => {
        const result = await saveService(storage, task, id, tag);
        return "error" in result ? result : result.task;
    });
}

export async function saveService(storage: TaskStorage, task: Task, id: string, tag: cockpit.FileTag, expectManual = false) {
    checkId(id);
    return withTaskChange(id, () => saveInactiveService(storage, task, id, tag, expectManual));
}

async function saveInactiveService(storage: TaskStorage, task: Task, id: string, tag: cockpit.FileTag, expectManual: boolean) {
    const { directory, uid } = storage;
    await validateDirectories(task);
    // A timer may have appeared while the manual task was open.
    if (expectManual && await inspectTimer(storage, id, "after"))
        throw taskError("change-conflict", "Unexpected timer");
    const current = tag === "-" ? null : await readInactive(storage, id, { tag });
    const created = current?.task.created ?? (await cockpit.spawn(["date", "-u", "+%Y-%m-%dT%H:%M:%SZ"], { err: "message" })).trim();
    let content: string;
    try {
        content = serializeTask(task, created);
    } catch (error) {
        throw taskError("invalid-task", errorMessage(error));
    }
    if (current && content === serializeTask(current.task, created))
        return current;
    if (tag === "-") {
        await cockpit.spawn(["mkdir", "-p", "--", directory], { err: "message" });
        await checkMetadata(directory, "dir", uid);
    }
    return writeService(storage, id, tag, content);
}

export async function writeService(storage: TaskStorage, id: string, tag: cockpit.FileTag, content: string) {
    checkId(id);
    if (tag !== "-")
        checkTag(tag);
    let written;
    try {
        written = await replaceFile(`${storage.directory}/cockpit-rsync-${id}.service`, content, tag);
    } catch (error) {
        const problem = error && typeof error === "object" && "problem" in error && error.problem;
        if (tag !== "-" || problem === "change-conflict" || problem === "access-denied" || problem === "not-found")
            throw error;

        // The create may have reached disk before the reply was lost. Read once on
        // a fresh connection, keeping the original UUID and exact creation timestamp.
        try {
            return await withTaskStorage(fresh => {
                if (fresh.directory !== storage.directory || fresh.uid !== storage.uid)
                    throw taskError("change-conflict", "Task storage changed during creation");
                return readInactive(fresh, id, { content });
            });
        } catch {
            return { id, severity: "warning", uncertain: true, error: cockpit.gettext("Could not confirm whether the task was created.") } as const;
        }
    }
    // Publication succeeded. Report the ID even if systemd cannot verify it; do not retry.
    try {
        checkTag(written);
        if (tag !== "-")
            await storage.bus.call(root, manager, "Reload", []);
        const snapshot = await readTask(storage, id, { content, tag: written });
        return { task: snapshot.task, tag: written };
    } catch (error) {
        return unverified(id, error);
    }
}

export async function listTasks(onVerified?: OnVerified, storage?: TaskStorage): Promise<SaveTaskResult[]> {
    if (!storage)
        return withTaskStorage(context => listTasks(onVerified, context));
    const { bus, directory, uid } = storage;
    const [files] = await bus.call(root, manager, "ListUnitFilesByPatterns", [[], ["cockpit-rsync-*.service"]]);
    const ids: string[] = [];
    for (const [path] of files as [string, string][]) {
        if (!path.startsWith(directory + "/"))
            continue;
        const match = serviceFilename.exec(path.slice(directory.length + 1));
        if (match)
            ids.push(match[1]);
    }
    if (ids.length)
        await checkMetadata(directory, "dir", uid);

    // Preserve manager order without serializing every service or opening unbounded file channels.
    const tasks: SaveTaskResult[] = [];
    for (let i = 0; i < ids.length; i += 8) {
        tasks.push(...await Promise.all(ids.slice(i, i + 8).map(async id => {
            let snapshot;
            try {
                snapshot = await readTask(storage, id);
            } catch (error) {
                return unverified(id, error);
            }
            await onVerified?.(snapshot);
            return snapshot.task;
        })));
    }
    return tasks;
}
