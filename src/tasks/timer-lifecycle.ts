// SPDX-License-Identifier: LGPL-2.1-or-later

import type cockpit from "cockpit";

import { manager, root, subscribeManager, unitJob, withTaskChange } from "./task-execution.js";
import {
    checkId, checkTag, checkTimerLinks, createTimer, errorMessage, inspectTimer, loadTimer, removeService, removeTimer, requireNoTimer,
    type SavedTask, taskError, type TaskStorage, timerConfiguration, timerNeedsReload, unitObject, updateTimer, verifyScheduleTask, writeService,
} from "./task-storage.js";
import { parseTimer, type Schedule, timerName } from "./timers.js";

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

interface ServiceEdit {
    tag: cockpit.FileTag;
    content?: string;
}

type ScheduleChange =
    | { kind: "create"; rules: readonly Schedule[] }
    | { kind: "replace"; tag: cockpit.FileTag; rules: readonly Schedule[]; recovery?: ScheduleRecovery }
    | { kind: "remove"; tag: cockpit.FileTag; expected?: Timer };

// A null outcome means a request was sent but its result is uncertain.
export interface ScheduleProgress {
    step: string;
    service?: Awaited<ReturnType<typeof writeService>>;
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

export function canRemoveTimer(timer: Timer) {
    if (timer.unitFileState !== "enabled" && timer.unitFileState !== "disabled")
        return false;
    if (timer.activeState === "inactive")
        return timer.subState === "dead";
    return timer.activeState === "active" && (timer.subState === "running" || timer.subState === "elapsed" ||
        (timer.subState === "waiting" && timer.nextElapseUSecRealtime !== null));
}

function checkActive(timer: Timer) {
    if (timer.activeState !== "active" || (timer.subState !== "waiting" && timer.subState !== "running"))
        throw taskError("unsupported-task", `Unexpected timer state: ${timer.activeState}/${timer.subState}`);
    if (timer.subState === "waiting" && timer.nextElapseUSecRealtime === null)
        throw taskError("unsupported-task", "Waiting timer has no valid next execution time");
}

async function cleanHistory(bus: cockpit.DBusClient, name: string, progress: ScheduleProgress) {
    progress.step = "clean";
    progress.cleaned = null;
    await bus.call(root, manager, "CleanUnit", [name, ["state"]]);
    progress.cleaned = true;
}

async function verifyStopped(storage: TaskStorage, id: string, current: Timer) {
    const name = timerName(`cockpit-rsync-${id}.service`);
    await checkTimerLinks(storage, name, current.unitFileState === "enabled");
    const stopped = await inspectTimer(storage, id, "after");
    if (stopped?.tag !== current.tag || stopped.unitFileState !== current.unitFileState ||
        stopped.activeState !== "inactive" || stopped.subState !== "dead")
        throw taskError("change-conflict", "Cannot confirm the original timer is stopped");
    return stopped;
}

async function stopTimer(storage: TaskStorage, id: string, current: Timer, verifyService: () => Promise<unknown>, progress: ScheduleProgress) {
    const { bus } = storage;
    const name = timerName(`cockpit-rsync-${id}.service`);
    const enabled = current.unitFileState === "enabled";
    if (current.activeState === "active") {
        progress.step = "stop";
        await subscribeManager(bus);
        await checkTimerLinks(storage, name, enabled);
        await verifyService();
        const beforeStop = await inspectTimer(storage, id, "after");
        if (beforeStop?.tag !== current.tag || beforeStop.unitFileState !== current.unitFileState ||
            beforeStop.activeState !== current.activeState || beforeStop.subState !== current.subState)
            throw taskError("change-conflict", "Timer changed before it could be stopped");
        progress.stopResult = null;
        progress.stopResult = await unitJob(bus, name, "StopUnit");
        if (progress.stopResult !== "done")
            throw new Error(`Timer stop job ${progress.stopResult}`);
        progress.step = "verify-stopped";
    }
    await verifyService();
    const stopped = await verifyStopped(storage, id, current);
    if (progress.recovery)
        progress.recovery.expected = enabled ? "enabled" : "disabled";
    return stopped;
}

async function unloadTimer(storage: TaskStorage, id: string, current: Timer, verifyService: () => Promise<unknown>, progress: ScheduleProgress) {
    const { bus } = storage;
    const name = timerName(`cockpit-rsync-${id}.service`);
    await cleanHistory(bus, name, progress);
    if (current.unitFileState === "enabled") {
        progress.step = "disable";
        await checkTimerLinks(storage, name, true);
        if (!await loadTimer(storage, id, { tag: current.tag }))
            throw taskError("change-conflict", "Timer disappeared before disablement");
        progress.enabled = null;
        await bus.call(root, manager, "DisableUnitFiles", [[name], false]);
    }
    progress.step = "verify-disabled";
    await bus.call(root, manager, "Reload", []);
    const [state] = await bus.call(root, manager, "GetUnitFileState", [name]);
    if (state !== "disabled")
        throw taskError("change-conflict", "Timer is not disabled");
    await checkTimerLinks(storage, name, false);
    progress.enabled = false;
    if (progress.recovery)
        progress.recovery.expected = "disabled";
    await verifyService();
    progress.step = "verify-unloaded";
    if (await unitObject(bus, name, "GetUnit"))
        throw taskError("task-busy", "Timer is still loaded. Cannot rule out retained trigger history");
}

async function finishSchedule(storage: TaskStorage, intent: ScheduleRecovery, written: Awaited<ReturnType<typeof createTimer>>,
    verifyService: () => Promise<{ task: SavedTask }>, progress: ScheduleProgress) {
    const { bus, directory } = storage;
    const { id, target } = intent;
    const name = timerName(`cockpit-rsync-${id}.service`);
    // An enabled timer stopped for a service edit (or a failed start)
    // can resume directly without discarding its persistent trigger history.
    const resume = intent.expected === "enabled";
    const reload = async () => {
        intent.expected = "reload";
        await bus.call(root, manager, "Reload", []);
        intent.expected = "disabled";
    };
    const verify = async () => {
        const active = intent.expected === "active";
        const timer = await inspectTimer(storage, id, active || resume ? "after" : "before");
        if (!timer || timer.tag !== written.tag || timer.deferReactivation !== written.deferReactivation)
            throw taskError("change-conflict", "Timer changed during activation");
        if (!matchesRecovery(timer, intent))
            throw taskError("unsupported-task", "Unexpected timer state during activation");
        if (active)
            checkActive(timer);
        return timer;
    };

    if (resume) {
        if (progress.stopResult !== "done")
            await subscribeManager(bus);
        await verifyService();
        await verify();
        await checkTimerLinks(storage, name, true);
        await startTimer(bus, name, intent, progress);
        return await verify();
    }
    if (progress.published)
        await reload();
    let fresh = await verify();
    if (fresh.supportsDeferReactivation && !fresh.deferReactivation) {
        progress.step = "upgrade";
        const { task } = await verifyService();
        written = await updateTimer(storage, task, fresh.tag, fresh.rules, true);
        intent.tag = written.tag;
        await reload();
        fresh = await verify();
    }
    await verifyService();
    if (target === "disabled") {
        await checkTimerLinks(storage, name, false);
        return fresh;
    }
    if (!progress.cleaned)
        await cleanHistory(bus, name, progress);
    if (target === "active" && progress.stopResult !== "done") {
        progress.step = "subscribe";
        await subscribeManager(bus);
    }
    progress.step = "enable";
    await checkTimerLinks(storage, name, false);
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
    await checkTimerLinks(storage, name, true);
    if (target !== "active")
        return ready;

    await startTimer(bus, name, intent, progress);
    return await verify();
}

async function startTimer(bus: cockpit.DBusClient, name: string, intent: ScheduleRecovery, progress: ScheduleProgress) {
    progress.step = "start";
    progress.jobResult = null;
    progress.jobResult = await unitJob(bus, name, "StartUnit");
    if (progress.jobResult !== "done")
        throw new Error(`Timer start job ${progress.jobResult}`);
    progress.step = "verify-active";
    intent.expected = "active";
}

function changeSchedule(storage: TaskStorage, task: SavedTask, change: Extract<ScheduleChange, { kind: "remove" }>, edit?: ServiceEdit): Promise<null>;
function changeSchedule(storage: TaskStorage, task: SavedTask, change: Exclude<ScheduleChange, { kind: "remove" }>, edit?: ServiceEdit): Promise<Timer>;
async function changeSchedule(storage: TaskStorage, task: SavedTask, change: ScheduleChange, edit?: ServiceEdit) {
    return withTaskChange(task.id, () => applySchedule(storage, task, change, edit));
}

async function applySchedule(storage: TaskStorage, task: SavedTask, change: ScheduleChange, edit?: ServiceEdit) {
    const { id } = task;
    checkId(id);
    if (change.kind !== "create")
        checkTag(change.tag);
    const { bus } = storage;
    const progress: ScheduleProgress = { step: "preflight", published: false, enabled: change.kind === "create" ? false : null };
    try {
        const service = `cockpit-rsync-${id}.service`;
        const name = timerName(service);
        const defer = storage.supportsDeferReactivation === true;
        const config = change.kind === "remove" ? null : timerConfiguration(task, change.rules, defer);
        const rules = config ? parseTimer(service, config).rules : [];
        let { serviceTag, verifyService } = await verifyScheduleTask(storage, task, config !== null && !edit?.content, edit?.tag);

        const recovery = change.kind === "replace" ? change.recovery : undefined;
        if (recovery && (recovery.id !== id || recovery.serviceTag !== serviceTag))
            throw taskError("change-conflict", "Task changed since the failed operation");
        if (recovery?.expected === "reload") {
            if ((await loadTimer(storage, id))?.tag !== recovery.tag)
                throw taskError("change-conflict", "Timer changed since the failed operation");
            if (await timerNeedsReload(storage, name)) {
                progress.step = "recover-reload";
                progress.recovery = recovery;
                await bus.call(root, manager, "Reload", []);
            }
        }

        // A verified retry may follow a service rename whose timer write failed.
        const current = await inspectTimer(storage, id, change.kind === "create" ? "before" : "after", recovery ? undefined : task.name);
        let target: ScheduleState = "active";
        let unchanged = false;
        if (!current) {
            if (change.kind === "remove" && !edit) {
                await checkTimerLinks(storage, name, false);
                return null;
            }
            if (change.kind !== "create")
                throw taskError(edit ? "change-conflict" : "not-found", "Missing timer");
            await checkTimerLinks(storage, name, "absent");
        } else {
            if (change.kind === "create")
                throw taskError("change-conflict", "Timer already exists");
            if (current.tag !== change.tag)
                throw taskError("change-conflict", "Timer changed since it was opened");
            if (change.kind === "remove" && change.expected &&
                (!canRemoveTimer(current) || current.unitFileState !== change.expected.unitFileState || current.activeState !== change.expected.activeState))
                throw taskError("change-conflict", "Timer state changed since it was opened");
            const enabled = current.unitFileState === "enabled";
            const active = current.activeState === "active";
            if ((!enabled && current.unitFileState !== "disabled") ||
                (!active && (current.activeState !== "inactive" || current.subState !== "dead")))
                throw taskError("unsupported-task", "Unexpected timer state");
            if (recovery && !matchesRecovery(current, recovery))
                throw taskError("change-conflict", "Timer state changed. Review the schedule before trying again");
            if (change.kind === "replace" && !enabled && active)
                throw taskError("unsupported-task", "Cannot replace a disabled timer while it is active");
            await checkTimerLinks(storage, name, enabled);
            progress.enabled = enabled;
            if (config) {
                const state = !enabled ? "disabled" : active ? "active" : "enabled";
                target = recovery?.target ?? state;
                unchanged = timerConfiguration(task, current.rules, defer).content === config.content;
                if (active && (recovery || unchanged))
                    checkActive(current);
                if (unchanged && state === target && !edit?.content && current.taskName === task.name)
                    return current;
                progress.recovery = { id, tag: current.tag, serviceTag, rules, target, expected: state };
            }

            let stopped = await stopTimer(storage, id, current, verifyService, progress);
            if (edit?.content) {
                // Publish only while the original timer is stopped. Verify both units
                // again after Reload before touching history or resuming the timer.
                progress.step = "service";
                progress.service = await writeService(storage, id, serviceTag, edit.content);
                if ("error" in progress.service)
                    throw taskError("unsupported-task", progress.service.error);
                task = progress.service.task;
                ({ serviceTag, verifyService } = await verifyScheduleTask(storage, task, false, progress.service.tag));
                if (progress.recovery)
                    progress.recovery.serviceTag = serviceTag;
                stopped = await verifyStopped(storage, id, current);
            }
            // A description-only change keeps the enablement link and persistent trigger history.
            if (unchanged && progress.recovery && (enabled || target === "disabled")) {
                if (current.taskName !== task.name) {
                    progress.step = "description";
                    progress.published = null;
                    const written = await updateTimer(storage, task, current.tag, current.rules, current.deferReactivation);
                    progress.published = true;
                    progress.recovery.tag = written.tag;
                    await bus.call(root, manager, "Reload", []);
                    await verifyService();
                    stopped = await verifyStopped(storage, id, { ...current, ...written });
                }
                if (target === "active")
                    return await finishSchedule(storage, progress.recovery, stopped, verifyService, progress);
                return stopped;
            }
            await unloadTimer(storage, id, current, verifyService, progress);

            if (change.kind === "remove") {
                progress.step = "remove";
                progress.removed = null;
                const removed = await removeTimer(storage, id, change.tag);
                if (!removed && change.expected)
                    throw taskError("change-conflict", "Timer disappeared during removal");
                progress.removed = true;
                progress.step = "verify-removed";
                await bus.call(root, manager, "Reload", []);
                if (await inspectTimer(storage, id, "after"))
                    throw taskError("change-conflict", "Timer still exists after removal");
                await checkTimerLinks(storage, name, change.expected ? "absent" : false);
                return null;
            }
        }

        progress.step = change.kind;
        let written;
        if (current && unchanged) {
            written = current;
        } else {
            progress.published = null;
            written = current
                ? await updateTimer(storage, task, current.tag, rules, current.supportsDeferReactivation)
                : await createTimer(storage, task, rules, defer);
            progress.published = true;
        }
        progress.recovery = { id, tag: written.tag, serviceTag, rules, target, expected: "disabled" };
        progress.step = change.kind === "create" ? "verify-created" : "verify-replaced";
        return await finishSchedule(storage, progress.recovery, written, verifyService, progress);
    } catch (error) {
        const failure = error instanceof Error ? error : Object.assign(new Error(errorMessage(error)), error);
        const problem = "problem" in failure && failure.problem;
        if (problem === "timer-unverified")
            progress.published = true;
        else if (progress.published === null && (problem === "change-conflict" || problem === "access-denied"))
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
    }
}

export function activateTimer(storage: TaskStorage, task: SavedTask, rules: readonly Schedule[], serviceTag?: cockpit.FileTag) {
    return changeSchedule(storage, task, { kind: "create", rules }, serviceTag === undefined ? undefined : { tag: serviceTag });
}

export function replaceSchedule(storage: TaskStorage, task: SavedTask, tag: cockpit.FileTag, rules: readonly Schedule[], edit?: ServiceEdit) {
    return changeSchedule(storage, task, { kind: "replace", tag, rules }, edit);
}

export function removeSchedule(storage: TaskStorage, task: SavedTask, tag: cockpit.FileTag, edit?: ServiceEdit) {
    return changeSchedule(storage, task, { kind: "remove", tag }, edit);
}

export async function deleteTask(storage: TaskStorage, task: SavedTask, tag: cockpit.FileTag, timer: Timer | null) {
    checkId(task.id);
    checkTag(tag);
    return withTaskChange(task.id, async () => {
        // Use the same removal as removeSchedule, keeping the lock through service deletion.
        if (timer !== null) {
            await applySchedule(storage, task, { kind: "remove", tag: timer.tag, expected: timer }, { tag });
        } else {
            await requireNoTimer(storage, task.id);
        }
        try {
            await removeService(storage, task, tag);
        } catch (error) {
            const failure = error instanceof Error ? error : new Error(errorMessage(error));
            throw Object.assign(failure, { scheduleRemoved: !!timer });
        }
    });
}

// Explicit caller action only. Recheck both tags and the requested schedule before restoring intent.
export function recoverSchedule(storage: TaskStorage, task: SavedTask, recovery: ScheduleRecovery) {
    return changeSchedule(storage, task, { kind: "replace", tag: recovery.tag, rules: recovery.rules, recovery });
}
