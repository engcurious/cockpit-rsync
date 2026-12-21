// SPDX-License-Identifier: LGPL-2.1-or-later
/// <reference lib="es2021.intl" />

import cockpit from "cockpit";
import { dateFormatLang, formatter } from "timeformat";
import type { TaskTimer } from "./task-storage.js";
import { inRange, scheduleTime, scheduleWeekdays, type Schedule } from "./timers.js";

const _ = cockpit.gettext;

export const frequencies = () => ({
    hourly: _("Hourly"),
    daily: _("Daily"),
    weekly: _("Weekly"),
    monthly: _("Monthly"),
});

export const weekdayLabels = (): Record<string, string> => ({
    Mon: _("Monday"),
    Tue: _("Tuesday"),
    Wed: _("Wednesday"),
    Thu: _("Thursday"),
    Fri: _("Friday"),
    Sat: _("Saturday"),
    Sun: _("Sunday"),
});

// Use UTC on both sides to preserve wall-clock readings across offsets and DST.
export const scheduleClock = () => formatter({ timeStyle: "short", timeZone: "UTC" });

export function displayScheduleTime(time: string, clock = scheduleClock()) {
    const value = scheduleTime(time);
    return value && clock.format(new Date(`1970-01-01T${value}:00Z`));
}

export function describeSchedule(rule: Schedule) {
    const { frequency } = rule;
    if (frequency === "hourly") {
        const { minute } = rule;
        if (!inRange(minute, 0, 59))
            return;
        if (minute === 0)
            return _("Every hour, on the hour.");
        return cockpit.format(cockpit.ngettext("Every hour, $0 minute past the hour.", "Every hour, $0 minutes past the hour.", minute), minute);
    }

    const at = displayScheduleTime(rule.time)?.replace(/\.$/, "");
    if (!at)
        return;
    if (frequency === "daily")
        return cockpit.format(_("Every day at $0."), at);
    if (frequency === "monthly" && inRange(rule.day, 1, 31))
        return cockpit.format(_("On day $0 of every month at $1."), rule.day, at);
    if (frequency === "weekly") {
        const days = scheduleWeekdays(rule.weekdays);
        const labels = weekdayLabels();
        if (days)
            return cockpit.format(_("Every $0 at $1."), new Intl.ListFormat(dateFormatLang()).format(days.map(day => labels[day])), at);
    }
}

export function scheduleSummary(timer: TaskTimer | undefined): { label: string; next?: Date; severity?: "warning" | "danger" } {
    if (timer === null)
        return { label: _("Manual") };

    const unavailable = { label: _("Unavailable"), severity: "warning" } as const;
    if (!timer)
        return unavailable;
    const { activeState, subState, unitFileState, rules, nextElapseUSecRealtime } = timer;
    if (activeState === "failed")
        return { label: _("Failed"), severity: "danger" };
    const disabled = unitFileState === "disabled";
    if (!disabled && unitFileState !== "enabled")
        return unavailable;
    if (activeState === "inactive" && subState === "dead")
        return { label: disabled ? _("Disabled") : _("Inactive") };
    if (activeState !== "active")
        return unavailable;
    if (subState === "elapsed")
        return { label: _("Elapsed"), severity: "warning" };
    if (subState !== "waiting" && subState !== "running")
        return unavailable;

    // A disabled but already active timer can still fire in the current session.
    const next = nextElapseUSecRealtime ? new Date(nextElapseUSecRealtime / 1000) : null;
    if (disabled)
        return { label: _("Disabled (active)"), severity: "warning", ...(next && { next }) };
    if (!next && subState === "waiting")
        return unavailable;
    const label = rules.length === 1
        ? frequencies()[rules[0].frequency]
        : cockpit.format(cockpit.ngettext("$0 schedule", "$0 schedules", rules.length), rules.length);
    return { label, ...(next && { next }) };
}
