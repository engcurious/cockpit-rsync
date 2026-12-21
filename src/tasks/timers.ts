// SPDX-License-Identifier: LGPL-2.1-or-later

import { serviceFilename, taskMarker, unitSection } from "./tasks.js";

export type Schedule =
    | { frequency: "hourly"; minute: number | "" }
    | { frequency: "daily"; time: string }
    | { frequency: "weekly"; weekdays: string[]; time: string }
    | { frequency: "monthly"; day: number | ""; time: string };

interface TimerFile {
    name: string;
    content: string;
}

const timerFormat = "1";
const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const pad = (value: number) => String(value).padStart(2, "0");

export const inRange = (value: number | "", min: number, max: number): value is number =>
    value !== "" && Number.isInteger(value) && value >= min && value <= max;

export function scheduleTime(time: string) {
    if (typeof time === "string" && /^([01]?\d|2[0-3]):[0-5]\d$/.test(time))
        return time.padStart(5, "0");
}

export function scheduleWeekdays(days: string[]) {
    if (Array.isArray(days) && days.length) {
        const ordered = weekdays.filter(day => days.includes(day));
        if (ordered.length === days.length)
            return ordered;
    }
}

export function timerName(service: string) {
    if (typeof service !== "string" || !serviceFilename.test(service))
        throw new Error("Invalid task service name");
    return service.replace(/\.service$/, ".timer");
}

function calendar(rule: Schedule): string {
    if (!rule || typeof rule !== "object" || Array.isArray(rule))
        throw new Error("Invalid schedule rule");
    if (rule.frequency === "hourly") {
        if (!inRange(rule.minute, 0, 59))
            throw new Error("Invalid hourly minute");
        return `*-*-* *:${pad(rule.minute)}:00`;
    }

    const time = scheduleTime(rule.time);
    if (!time)
        throw new Error("Invalid schedule time");
    switch (rule.frequency) {
    case "daily":
        return `*-*-* ${time}:00`;
    case "weekly": {
        const days = scheduleWeekdays(rule.weekdays);
        if (!days)
            throw new Error("Invalid or duplicate weekdays");
        return `${days.join(",")} *-*-* ${time}:00`;
    }
    case "monthly":
        if (!inRange(rule.day, 1, 31))
            throw new Error("Invalid day of month");
        return `*-*-${pad(rule.day)} ${time}:00`;
    default:
        throw new Error("Unsupported schedule frequency");
    }
}

function normalizeCalendar(expression: string) {
    // systemd compresses consecutive weekdays and omits the full week.
    const expanded = expression.replace(/([A-Z][a-z]{2})\.\.([A-Z][a-z]{2})/g, (range, first, last) => {
        const start = weekdays.indexOf(first);
        const end = weekdays.indexOf(last);
        return start >= 0 && end > start ? weekdays.slice(start, end + 1).join(",") : range;
    });
    const week = weekdays.join(",") + " ";
    return expanded.startsWith(week) ? expanded.slice(week.length) : expanded;
}

export function matchesTimerCalendar(rules: readonly Schedule[], entries: unknown) {
    if (!Array.isArray(entries) || entries.length !== rules.length)
        return false;
    const actual: string[] = [];
    for (const entry of entries) {
        // The third tuple member is a runtime timestamp, not part of the rule.
        if (!Array.isArray(entry) || entry.length !== 3 || entry[0] !== "OnCalendar" || typeof entry[1] !== "string")
            return false;
        actual.push(normalizeCalendar(entry[1]));
    }
    actual.sort();
    const expected = rules.map(rule => normalizeCalendar(calendar(rule))).sort();
    return expected.every((value, i) => value === actual[i]);
}

function scheduleExpressions(rules: readonly Schedule[]) {
    const expressions = new Set(Array.from(rules, calendar));
    return expressions.size === rules.length ? expressions : null;
}

export function scheduleIssue(rules: readonly Schedule[]) {
    try {
        return scheduleExpressions(rules) ? null : "duplicate";
    } catch {
        return "incomplete";
    }
}

export function serializeTimer(service: string, taskName: string, rules: readonly Schedule[], deferReactivation: boolean): TimerFile | null {
    const name = timerName(service);
    if (!Array.isArray(rules) || typeof deferReactivation !== "boolean")
        throw new Error("Invalid timer configuration");
    if (!rules.length)
        return null;
    return { name, content: timerContent(unitSection(taskName), rules, deferReactivation) };
}

function timerContent(unit: string, rules: readonly Schedule[], deferReactivation: boolean) {
    const expressions = scheduleExpressions(rules);
    if (!expressions)
        throw new Error("Duplicate schedule");
    return `${taskMarker}${timerFormat}

${unit}[Timer]
${Array.from(expressions, expression => "OnCalendar=" + expression).join("\n")}
Persistent=true
${deferReactivation ? "DeferReactivation=true\n" : ""}
[Install]
WantedBy=timers.target
`;
}

function parseCalendar(line: string): Schedule {
    const hourly = /^OnCalendar=\*-\*-\* \*:(\d{2}):00$/.exec(line);
    if (hourly)
        return { frequency: "hourly", minute: Number(hourly[1]) };
    const daily = /^OnCalendar=\*-\*-\* (\d{2}:\d{2}):00$/.exec(line);
    if (daily)
        return { frequency: "daily", time: daily[1] };
    const weekly = /^OnCalendar=([A-Za-z,]+) \*-\*-\* (\d{2}:\d{2}):00$/.exec(line);
    if (weekly)
        return { frequency: "weekly", weekdays: weekly[1].split(","), time: weekly[2] };
    const monthly = /^OnCalendar=\*-\*-(\d{2}) (\d{2}:\d{2}):00$/.exec(line);
    if (monthly)
        return { frequency: "monthly", day: Number(monthly[1]), time: monthly[2] };
    throw new Error("Unsupported calendar expression");
}

export function parseTimer(service: string, { name, content }: TimerFile) {
    if (name !== timerName(service))
        throw new Error("Timer does not match the task service");
    if (typeof content !== "string")
        throw new Error("Invalid timer content");
    const lines = content.split("\n");
    if (lines[0] !== taskMarker + timerFormat)
        throw new Error("Invalid timer marker or unsupported format");
    // Early Format 1 timers omitted the entire [Unit] section.
    const description = lines.find(line => line.startsWith("Description="));
    const taskName = description === undefined ? null : description.slice("Description=".length).replace(/%%/g, "%");
    const unit = taskName === null ? "" : unitSection(taskName);
    const rules = lines.filter(line => line.startsWith("OnCalendar=")).map(parseCalendar);
    const deferReactivation = lines.includes("DeferReactivation=true");

    // Regeneration validates values and catches every unrecognized or reordered directive.
    if (!rules.length || timerContent(unit, rules, deferReactivation) !== content)
        throw new Error("Timer differs from the generated configuration");
    return { taskName, rules, deferReactivation };
}
