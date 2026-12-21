// SPDX-License-Identifier: LGPL-2.1-or-later

import cockpit from "cockpit";

import {
    checkTag, inspectTimer, type loadTaskForEdit, readInactive, saveService, type SaveTaskResult,
    type TaskStorage, timerConfiguration, validateDirectories, withTaskStorage,
} from "./task-storage.js";
import { serializeTask, type Task } from "./tasks.js";
import { activateTimer, recoverSchedule, removeSchedule, replaceSchedule, type ScheduleProgress, type ScheduleRecovery } from "./timer-lifecycle.js";
import type { Schedule } from "./timers.js";

const _ = cockpit.gettext;

export type OriginalTask = Awaited<ReturnType<typeof loadTaskForEdit>>;
type Service = Pick<OriginalTask, "task" | "tag">;
type Retry = OriginalTask | (Service & { recovery: ScheduleRecovery });

export interface PartialSave {
    id: string;
    title: string;
    detail: string;
    retry?: Retry;
}

function timerStatus(timer: ScheduleProgress["observed"]) {
    if (timer === null)
        return _("No timer was found.");
    if (timer?.activeState === "active")
        return _("The timer is active.");
    if (timer?.activeState === "inactive")
        return timer.unitFileState === "disabled" ? _("The timer is disabled.") : _("The timer is inactive.");
    return _("The timer state is unknown. Check the task in systemd.");
}

export function deleteError(name: string, error: unknown) {
    const failure = error as { problem?: string; progress?: ScheduleProgress; scheduleRemoved?: boolean; serviceMissing?: boolean };
    const progress = failure.progress;
    if (progress && progress.step !== "preflight") {
        const title = progress.removed || progress.fileTag === null
            ? _("The timer file was removed, but systemd could not confirm the change.")
            : _("The task was kept, but the schedule could not be removed.");
        return title + " " + timerStatus(progress.observed);
    }
    const prefix = failure.scheduleRemoved ? _("The schedule was removed.") + " " : "";
    if (failure.serviceMissing)
        return prefix + _("The service file is gone, but deletion could not be verified. Check the systemd user manager.");
    if ("serviceMissing" in failure && failure.serviceMissing === undefined)
        return prefix + _("Could not confirm task deletion. Check the service file and reload the systemd user manager.");
    if (failure.problem === "task-busy")
        return prefix + _("Wait for the task and any pending jobs to finish before deleting it.");
    if (["change-conflict", "not-found", "unsupported-task", "invalid-task"].includes(failure.problem ?? ""))
        return prefix + cockpit.format(_("Task $0 has changed or could not be verified. Reload the page."), name);
    return prefix + cockpit.format(_("Could not delete task $0. Check the service file permissions and your systemd user session."), name);
}

async function partialSave(storage: TaskStorage, task: Task, service: Service, progress: ScheduleProgress, removing: boolean, original?: Retry) {
    const { id, created } = service.task;
    const { recovery } = progress;
    const timer = progress.step === "preflight" ? await inspectTimer(storage, id).catch(() => undefined) : progress.observed;
    const result: PartialSave = { id, title: _("The task was saved, but scheduling did not finish."), detail: timerStatus(timer) };
    const saved = progress.service ?? service;
    const verified = "error" in saved ? undefined : await readInactive(storage, id, { tag: saved.tag }).catch(() => undefined);
    if (!verified) {
        result.title = _("The task could not be verified. Check the saved task before making further changes.");
    } else if (serializeTask(task, created) !== serializeTask(verified.task, created)) {
        result.title = _("The task settings were not updated. Check the schedule before trying again.");
    } else if (progress.removed === null || progress.published === null) {
        result.title = _("The task was saved, but the schedule change could not be confirmed.");
    } else if (removing) {
        result.title = progress.removed
            ? _("The timer file was removed, but systemd could not confirm the change.")
            : _("The task was kept, but the schedule could not be removed.");
        if (timer && original && "timer" in original && timer.tag === original.timer?.tag && progress.removed === undefined)
            result.retry = { ...verified, timer };
    } else {
        if (progress.published)
            result.title = _("The task and schedule were saved, but timer setup did not finish.");
        if (recovery && recovery.serviceTag === verified.tag)
            result.retry = { ...verified, recovery };
        else if (timer === null && (!original || ("timer" in original && !original.timer)) && progress.published === false)
            result.retry = { ...verified, timer };
    }
    return result;
}

export async function saveTaskForm(task: Task, rules: readonly Schedule[], original?: Retry): Promise<SaveTaskResult | PartialSave> {
    const id = original?.task.id ?? crypto.randomUUID();
    if (rules.length)
        timerConfiguration(`cockpit-rsync-${id}.service`, rules, true);
    if (original)
        checkTag(original.tag);

    return withTaskStorage(async storage => {
        let service: Service;
        let content: string | undefined;
        if (original) {
            const requested = serializeTask(task, original.task.created);
            if (requested !== serializeTask(original.task, original.task.created))
                content = requested;
        }
        // An existing timer owns the service update until it has safely stopped.
        const manual = original && "timer" in original && !original.timer;
        if (!original || (manual && (content || !rules.length))) {
            const saved = await saveService(storage, task, id, original?.tag ?? "-", !!original);
            if ("uncertain" in saved)
                return { id, title: saved.error, detail: _("Check the Tasks page before creating this task again.") };
            if (!rules.length)
                return "error" in saved ? saved : saved.task;
            if ("error" in saved) {
                return { id, title: _("The task was saved but could not be verified. Do not create it again."), detail: _("Scheduling was not attempted.") };
            }
            service = saved;
        } else {
            service = original;
            if (content || !rules.length)
                await validateDirectories(task);
        }
        try {
            if (original && "recovery" in original)
                await recoverSchedule(storage, service.task, original.recovery);
            else if (original?.timer) {
                const edit = { tag: service.tag, ...(content && { content }) };
                if (rules.length)
                    await replaceSchedule(storage, service.task, original.timer.tag, rules, edit);
                else
                    await removeSchedule(storage, service.task, original.timer.tag, edit);
            } else if (rules.length) {
                await activateTimer(storage, service.task, rules, service.tag);
            }
            return { ...task, id, created: service.task.created };
        } catch (error) {
            const progress = (error as { progress?: ScheduleProgress }).progress;
            if (service === original && !("recovery" in service) && (!progress || progress.step === "preflight"))
                throw error;
            // Once the service was published, even an early failure must retain its identity.
            return partialSave(storage, task, service, progress ?? { step: "preflight", published: false, enabled: null }, !rules.length, original);
        }
    });
}
