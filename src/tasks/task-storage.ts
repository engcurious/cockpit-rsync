// SPDX-License-Identifier: LGPL-2.1-or-later

import cockpit from "cockpit";
import { fsinfo } from "cockpit/fsinfo";

import { subscribeManager, systemd, unitJob } from "./task-execution.js";
import { isValidCreated, reconstructTask, serializeTask, serviceFilename, taskFormat, taskMarker, type Task } from "./tasks.js";
import { matchesTimerCalendar, parseTimer, serializeTimer, timerName, type Schedule } from "./timers.js";

const maxReadSize = 1024 * 1024;
const manager = systemd + ".Manager";
const root = "/org/freedesktop/systemd1";
const properties = "org.freedesktop.DBus.Properties";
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

function taskError(problem: "invalid-task" | "unsupported-task" | "not-found" | "change-conflict" | "task-busy" | "timer-unverified", message: string) {
    return Object.assign(new Error(message), { problem });
}

function checkId(id: string) {
    if (typeof id !== "string" || !serviceFilename.test(`cockpit-rsync-${id}.service`))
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

type TaskStorage = Awaited<ReturnType<typeof taskStorage>>;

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

async function readTimer(storage: TaskStorage, service: string, expected?: { tag: cockpit.FileTag; content?: string }) {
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

export async function loadTimer(storage: TaskStorage, id: string) {
    checkId(id);
    return readTimer(storage, `cockpit-rsync-${id}.service`);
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

function timestamp(value: unknown) {
    return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

function requireNoJob(unit: Record<string, cockpit.Variant>) {
    const job = unit.Job?.v;
    if (!Array.isArray(job) || job[0] !== 0 || job[1] !== "/")
        throw taskError("task-busy", "Cannot confirm that the unit has no pending job");
}

export async function inspectTimer(storage: TaskStorage, id: string, activation?: "before" | "after") {
    const file = await loadTimer(storage, id);
    const service = `cockpit-rsync-${id}.service`;
    const name = timerName(service);
    const { bus, directory } = storage;
    let object;
    try {
        [object] = await bus.call(root, manager, "LoadUnit", [name]);
    } catch (error) {
        if (!file && error && typeof error === "object" && "name" in error && error.name === systemd + ".NoSuchUnit")
            return null;
        throw error;
    }
    if (typeof object !== "string" || !object.startsWith(root + "/unit/"))
        throw taskError("unsupported-task", "Invalid systemd timer path");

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

export async function createTimer(storage: TaskStorage, id: string, rules: readonly Schedule[], deferReactivation: boolean) {
    return saveTimer(storage, id, "-", rules, deferReactivation);
}

export async function updateTimer(storage: TaskStorage, id: string, tag: cockpit.FileTag, rules: readonly Schedule[], deferReactivation: boolean) {
    checkTag(tag);
    return saveTimer(storage, id, tag, rules, deferReactivation);
}

function timerConfiguration(service: string, rules: readonly Schedule[], deferReactivation: boolean) {
    let timer;
    try {
        timer = serializeTimer(service, rules, deferReactivation);
    } catch (error) {
        throw taskError("invalid-task", errorMessage(error));
    }
    if (!timer)
        throw taskError("invalid-task", "A timer requires at least one schedule");
    // Generated timers are ASCII. Never publish a file too large to read back.
    if (timer.content.length > maxReadSize)
        throw taskError("invalid-task", "Timer exceeds the file size limit");

    return timer;
}

async function saveTimer(storage: TaskStorage, id: string, tag: cockpit.FileTag, rules: readonly Schedule[], deferReactivation: boolean) {
    checkId(id);
    const service = `cockpit-rsync-${id}.service`;
    const timer = timerConfiguration(service, rules, deferReactivation);
    const current = await readTimer(storage, service, { tag });
    if (!current && tag !== "-")
        throw taskError("not-found", "Missing timer");
    const written = await replaceFile(`${storage.directory}/${timer.name}`, timer.content, tag);
    try {
        checkTag(written);
        const result = await readTimer(storage, service, { tag: written, content: timer.content });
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
    if (await readTimer(storage, service, { tag }))
        await replaceFile(`${storage.directory}/${timerName(service)}`, null, tag);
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

function errorMessage(error: unknown) {
    const message = error && typeof error === "object" && "message" in error ? error.message : error;
    return cockpit.message(String(message));
}

type OnVerified = (snapshot: Awaited<ReturnType<typeof readTask>>) => void;

async function readInactive(storage: TaskStorage, id: string,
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
        await replaceFile(`${directory}/cockpit-rsync-${id}.service`, content, tag);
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
            const match = serviceFilename.exec(path.slice(directory.length + 1));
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

const changingTimers = new Set<string>();
type Timer = NonNullable<Awaited<ReturnType<typeof inspectTimer>>>;
type ScheduleState = "disabled" | "enabled" | "active";

export interface ScheduleRecovery {
    id: string;
    serviceTag: cockpit.FileTag;
    tag: cockpit.FileTag;
    rules: readonly Schedule[];
    target: ScheduleState;
    expected: ScheduleState | "reload";
}

// A failed publication reload must also lead back to an inactive, disabled timer.
function matchesRecovery(timer: Timer, { expected }: ScheduleRecovery) {
    if (expected === "active")
        return timer.unitFileState === "enabled" && timer.activeState === "active";
    return timer.activeState === "inactive" && timer.subState === "dead" &&
        timer.unitFileState === (expected === "reload" ? "disabled" : expected);
}

type ScheduleChange =
    | { kind: "create"; rules: readonly Schedule[] }
    | { kind: "replace"; tag: cockpit.FileTag; rules: readonly Schedule[]; recovery?: ScheduleRecovery }
    | { kind: "remove"; tag: cockpit.FileTag };

// A null outcome means a request was sent but its result is uncertain.
export interface ScheduleProgress {
    step: string;
    published: boolean | null;
    enabled: boolean | null;
    jobResult?: string | null;
    stopResult?: string | null;
    cleaned?: boolean | null;
    removed?: boolean | null;
    recovery?: ScheduleRecovery;
    observed?: Timer | null;
    fileTag?: cockpit.FileTag | null;
}

function checkService({ unit }: Awaited<ReturnType<typeof readTask>>) {
    requireNoJob(unit);
    if (unit.ActiveState?.v !== "inactive")
        throw taskError("task-busy", "Task is not inactive");
}

function checkActive(timer: Timer) {
    if (timer.activeState !== "active" || (timer.subState !== "waiting" && timer.subState !== "running"))
        throw taskError("unsupported-task", `Unexpected timer state: ${timer.activeState}/${timer.subState}`);
    if (timer.subState === "waiting" && timer.nextElapseUSecRealtime === null)
        throw taskError("unsupported-task", "Waiting timer has no valid next execution time");
}

async function checkLinks({ bus, directory, uid }: TaskStorage, name: string, expected: boolean | "absent") {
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

async function loadedTimer(bus: cockpit.DBusClient, name: string) {
    // LoadUnit would recreate exactly the unit whose absence we need to prove.
    try {
        const [object] = await bus.call(root, manager, "GetUnit", [name]);
        if (typeof object !== "string" || !object.startsWith(root + "/unit/"))
            throw taskError("unsupported-task", "Invalid systemd timer path");
        return object;
    } catch (error) {
        if (error && typeof error === "object" && "name" in error && error.name === systemd + ".NoSuchUnit")
            return null;
        throw error;
    }
}

async function cleanHistory(bus: cockpit.DBusClient, name: string, progress: ScheduleProgress) {
    progress.step = "clean";
    progress.cleaned = null;
    await bus.call(root, manager, "CleanUnit", [name, ["state"]]);
    progress.cleaned = true;
}

async function stopAndUnload(storage: TaskStorage, id: string, current: Timer, verifyService: () => Promise<unknown>, progress: ScheduleProgress) {
    const { bus } = storage;
    const service = `cockpit-rsync-${id}.service`;
    const name = timerName(service);
    if (current.activeState === "active") {
        progress.step = "stop";
        await subscribeManager(bus);
        await checkLinks(storage, name, current.unitFileState === "enabled");
        const beforeStop = await inspectTimer(storage, id, "after");
        if (beforeStop?.tag !== current.tag || beforeStop.unitFileState !== current.unitFileState ||
            beforeStop.activeState !== current.activeState || beforeStop.subState !== current.subState)
            throw taskError("change-conflict", "Timer changed before it could be stopped");
        progress.stopResult = null;
        progress.stopResult = await unitJob(bus, name, "StopUnit");
        if (progress.stopResult !== "done")
            throw new Error(`Timer stop job ${progress.stopResult}`);
        progress.step = "verify-stopped";
        const stopped = await inspectTimer(storage, id, "after");
        if (stopped?.tag !== current.tag || stopped.unitFileState !== current.unitFileState ||
            stopped.activeState !== "inactive" || stopped.subState !== "dead")
            throw taskError("change-conflict", "Cannot confirm the original timer stopped");
        if (progress.recovery)
            progress.recovery.expected = current.unitFileState === "enabled" ? "enabled" : "disabled";
        await verifyService();
    }

    await cleanHistory(bus, name, progress);
    if (current.unitFileState === "enabled") {
        progress.step = "disable";
        await checkLinks(storage, name, true);
        if (!await readTimer(storage, service, { tag: current.tag }))
            throw taskError("change-conflict", "Timer disappeared before disablement");
        progress.enabled = null;
        await bus.call(root, manager, "DisableUnitFiles", [[name], false]);
    }
    progress.step = "verify-disabled";
    await bus.call(root, manager, "Reload", []);
    const [state] = await bus.call(root, manager, "GetUnitFileState", [name]);
    if (state !== "disabled")
        throw taskError("change-conflict", "Timer is not disabled");
    await checkLinks(storage, name, false);
    progress.enabled = false;
    if (progress.recovery)
        progress.recovery.expected = "disabled";
    await verifyService();
    progress.step = "verify-unloaded";
    if (await loadedTimer(bus, name))
        throw taskError("task-busy", "Timer is still loaded. Cannot rule out retained trigger history");
}

async function finishSchedule(storage: TaskStorage, intent: ScheduleRecovery, written: Awaited<ReturnType<typeof createTimer>>,
    verifyService: () => Promise<unknown>, progress: ScheduleProgress) {
    const { bus, directory } = storage;
    const { id, target } = intent;
    const name = timerName(`cockpit-rsync-${id}.service`);
    const reload = async () => {
        intent.expected = "reload";
        await bus.call(root, manager, "Reload", []);
        intent.expected = "disabled";
    };
    const verify = async () => {
        const active = intent.expected === "active";
        const timer = await inspectTimer(storage, id, active ? "after" : "before");
        if (!timer || timer.tag !== written.tag || timer.deferReactivation !== written.deferReactivation)
            throw taskError("change-conflict", "Timer changed during activation");
        if (!matchesRecovery(timer, intent))
            throw taskError("unsupported-task", "Unexpected timer state during activation");
        if (active)
            checkActive(timer);
        return timer;
    };

    if (progress.published)
        await reload();
    let fresh = await verify();
    if (fresh.supportsDeferReactivation && !fresh.deferReactivation) {
        progress.step = "upgrade";
        written = await updateTimer(storage, id, fresh.tag, fresh.rules, true);
        intent.tag = written.tag;
        await reload();
        fresh = await verify();
    }
    if (target === "disabled") {
        await checkLinks(storage, name, false);
        return fresh;
    }
    if (!progress.cleaned)
        await cleanHistory(bus, name, progress);
    if (target === "active" && progress.stopResult !== "done") {
        progress.step = "subscribe";
        await subscribeManager(bus);
    }
    progress.step = "enable";
    await checkLinks(storage, name, false);
    progress.enabled = null;
    const [install, changes] = await bus.call(root, manager, "EnableUnitFiles", [[name], false, false]);
    const change = Array.isArray(changes) && changes.length === 1 && changes[0];
    if (install !== true || !Array.isArray(change) || change[0] !== "symlink" ||
        change[1] !== `${directory}/timers.target.wants/${name}` || change[2] !== `${directory}/${name}`)
        throw taskError("change-conflict", "Could not confirm creation of the timer enablement link");
    progress.enabled = true;
    intent.expected = "enabled";
    progress.step = "verify-enabled";
    await bus.call(root, manager, "Reload", []);
    await verifyService();
    const ready = await verify();
    await checkLinks(storage, name, true);
    if (target !== "active")
        return ready;

    progress.step = "start";
    progress.jobResult = null;
    progress.jobResult = await unitJob(bus, name, "StartUnit");
    if (progress.jobResult !== "done")
        throw new Error(`Timer start job ${progress.jobResult}`);
    progress.step = "verify-active";
    intent.expected = "active";
    return await verify();
}

function changeSchedule(storage: TaskStorage, task: SavedTask, change: Extract<ScheduleChange, { kind: "remove" }>): Promise<null>;
function changeSchedule(storage: TaskStorage, task: SavedTask, change: Exclude<ScheduleChange, { kind: "remove" }>): Promise<Timer>;
async function changeSchedule(storage: TaskStorage, task: SavedTask, change: ScheduleChange) {
    const { id } = task;
    checkId(id);
    if (change.kind !== "create")
        checkTag(change.tag);
    if (changingTimers.has(id))
        throw taskError("task-busy", "Timer change already in progress");
    changingTimers.add(id);
    const { bus, directory } = storage;
    const progress: ScheduleProgress = { step: "preflight", published: false, enabled: change.kind === "create" ? false : null };
    try {
        const service = `cockpit-rsync-${id}.service`;
        const name = timerName(service);
        const defer = storage.supportsDeferReactivation === true;
        const config = change.kind === "remove" ? null : timerConfiguration(service, change.rules, defer);
        const rules = config ? parseTimer(service, config).rules : [];
        const content = serializeTask(task, task.created);
        const original = await readInactive(storage, id, { content }, checkService);
        const verifyService = () => readInactive(storage, id, { content, tag: original.tag }, checkService);
        if (config)
            await validateDirectories(original.task);

        const recovery = change.kind === "replace" && change.recovery;
        if (recovery && (recovery.id !== id || recovery.serviceTag !== original.tag))
            throw taskError("change-conflict", "Task changed since the failed operation");
        if (recovery && recovery.expected === "reload") {
            if ((await loadTimer(storage, id))?.tag !== recovery.tag)
                throw taskError("change-conflict", "Timer changed since the failed operation");
            // A previous write may have succeeded while its reload failed.
            const object = await loadedTimer(bus, name);
            if (object) {
                const unit = await unitProperties(bus, object, "Unit");
                requireNoJob(unit);
                const missing = unit.LoadState?.v === "not-found";
                if (missing || unit.NeedDaemonReload?.v === true) {
                    const overrides = unit.DropInPaths?.v;
                    if (unit.Id?.v !== name || unit.ActiveState?.v !== "inactive" || unit.SubState?.v !== "dead" ||
                        unit.UnitFileState?.v !== (missing ? "" : "disabled") ||
                        unit.FragmentPath?.v !== (missing ? "" : `${directory}/${name}`) || !Array.isArray(overrides) || overrides.length)
                        throw taskError("unsupported-task", "Cannot safely reload a changed timer");
                    progress.step = "recover-reload";
                    progress.recovery = recovery;
                    await bus.call(root, manager, "Reload", []);
                }
            }
        }

        const current = await inspectTimer(storage, id, change.kind === "create" ? "before" : "after");
        let target: ScheduleState = "active";
        let written: Awaited<ReturnType<typeof createTimer>>;
        if (change.kind === "create") {
            if (current)
                throw taskError("change-conflict", "Timer already exists");
            await checkLinks(storage, name, "absent");
            progress.step = "create";
            progress.published = null;
            written = await createTimer(storage, id, rules, defer);
            progress.published = true;
        } else {
            if (!current) {
                if (change.kind !== "remove")
                    throw taskError("not-found", "Missing timer");
                await checkLinks(storage, name, false);
                return null;
            }
            if (current.tag !== change.tag)
                throw taskError("change-conflict", "Timer changed since it was opened");
            const enabled = current.unitFileState === "enabled";
            const active = current.activeState === "active";
            if ((!enabled && current.unitFileState !== "disabled") ||
                (!active && (current.activeState !== "inactive" || current.subState !== "dead")))
                throw taskError("unsupported-task", "Unexpected timer state");
            if (recovery && !matchesRecovery(current, recovery))
                throw taskError("change-conflict", "Timer state changed. Review the schedule before trying again");
            if (change.kind === "replace" && !enabled && active)
                throw taskError("unsupported-task", "Cannot replace a disabled timer while it is active");
            await checkLinks(storage, name, enabled);
            progress.enabled = enabled;
            const state = !enabled ? "disabled" : active ? "active" : "enabled";
            target = recovery ? recovery.target : state;
            const unchanged = config && current.deferReactivation === current.supportsDeferReactivation &&
                timerConfiguration(service, current.rules, defer).content === config.content;
            if (active && (recovery || unchanged))
                checkActive(current);
            if (unchanged && state === target)
                return current;
            if (config)
                progress.recovery = { id, tag: current.tag, serviceTag: original.tag, rules, target, expected: state };

            await stopAndUnload(storage, id, current, verifyService, progress);

            if (change.kind === "remove") {
                progress.step = "remove";
                progress.removed = null;
                await removeTimer(storage, id, change.tag);
                progress.removed = true;
                progress.step = "verify-removed";
                await bus.call(root, manager, "Reload", []);
                if (await inspectTimer(storage, id, "after"))
                    throw taskError("change-conflict", "Timer still exists after removal");
                await checkLinks(storage, name, false);
                return null;
            }
            progress.step = "replace";
            if (unchanged) {
                written = current;
            } else {
                progress.published = null;
                written = await updateTimer(storage, id, change.tag, rules, current.supportsDeferReactivation);
                progress.published = true;
            }
        }

        progress.recovery = { id, tag: written.tag, serviceTag: original.tag, rules, target, expected: "disabled" };
        progress.step = change.kind === "create" ? "verify-created" : "verify-replaced";
        return await finishSchedule(storage, progress.recovery, written, verifyService, progress);
    } catch (error) {
        const failure = error instanceof Error ? error : Object.assign(new Error(errorMessage(error)), error);
        if ("problem" in failure && failure.problem === "timer-unverified")
            progress.published = true;
        else if ("problem" in failure && (failure.problem === "change-conflict" || failure.problem === "access-denied") && progress.published === null)
            progress.published = false;
        if (progress.step !== "preflight") {
            try {
                progress.observed = await inspectTimer(storage, id);
                progress.fileTag = progress.observed?.tag ?? null;
            } catch {
                // A manager failure can leave a verified file without a verified unit.
                const file = await loadTimer(storage, id).catch(() => undefined);
                if (file !== undefined)
                    progress.fileTag = file?.tag ?? null;
            }
            const { recovery, observed } = progress;
            if (recovery && (progress.fileTag !== recovery.tag ||
                (observed ? !matchesRecovery(observed, recovery) : recovery.expected !== "reload")))
                delete progress.recovery;
        }
        throw Object.assign(failure, { progress });
    } finally {
        changingTimers.delete(id);
    }
}

export function activateTimer(storage: TaskStorage, task: SavedTask, rules: readonly Schedule[]) {
    return changeSchedule(storage, task, { kind: "create", rules });
}

export function replaceSchedule(storage: TaskStorage, task: SavedTask, tag: cockpit.FileTag, rules: readonly Schedule[]) {
    return changeSchedule(storage, task, { kind: "replace", tag, rules });
}

export function removeSchedule(storage: TaskStorage, task: SavedTask, tag: cockpit.FileTag) {
    return changeSchedule(storage, task, { kind: "remove", tag });
}

// Explicit caller action only. Recheck both tags and the requested schedule before restoring intent.
export function recoverSchedule(storage: TaskStorage, task: SavedTask, recovery: ScheduleRecovery) {
    return changeSchedule(storage, task, { kind: "replace", tag: recovery.tag, rules: recovery.rules, recovery });
}
