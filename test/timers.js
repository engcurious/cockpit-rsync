// SPDX-License-Identifier: LGPL-2.1-or-later

import { registerHooks } from "node:module";
import QUnit from "qunit";

let parseTimer, scheduleIssue, serializeTimer;
QUnit.module("task timers", {
    async before() {
        // Resolve the browser's .js import to the TypeScript source, as in task-storage.js.
        const hook = registerHooks({
            resolve(specifier, context, next) {
                return next(specifier === "./tasks.js" ? "./tasks.ts" : specifier, context);
            },
        });
        try {
            ({ parseTimer, scheduleIssue, serializeTimer } = await import("../src/tasks/timers.ts"));
        } finally {
            hook.deregister();
        }
    },
});

const stem = "cockpit-rsync-5d9ad1ff-e5e5-48f6-8da8-162825f30596";
const service = stem + ".service";
const taskName = "Daily 100% %h 旅行";
const daily = { frequency: "daily", time: "02:00" };
const weekly = { frequency: "weekly", weekdays: ["Mon", "Tue"], time: "21:00" };

QUnit.test("manual tasks have no timer, but empty or corrupt files are errors", assert => {
    assert.strictEqual(serializeTimer(service, taskName, [], true), null);
    assert.strictEqual(serializeTimer(service, taskName, [], false), null);
    const file = serializeTimer(service, taskName, [daily], true);
    for (const content of ["", null, file.content.replace(/^OnCalendar=.*\n/m, "")])
        assert.throws(() => parseTimer(service, { ...file, content }));
});

QUnit.test("mixed rules retain order, use local time and round-trip both compatibility choices", assert => {
    const rules = [
        { frequency: "hourly", minute: 15 },
        daily,
        weekly,
        { ...weekly, weekdays: ["Sat", "Sun"], time: "11:00" },
        { frequency: "monthly", day: 6, time: "04:00" },
    ];
    const expected = `# Managed by cockpit-rsync. Format: 1

[Unit]
Description=Daily 100%% %%h 旅行

[Timer]
OnCalendar=*-*-* *:15:00
OnCalendar=*-*-* 02:00:00
OnCalendar=Mon,Tue *-*-* 21:00:00
OnCalendar=Sat,Sun *-*-* 11:00:00
OnCalendar=*-*-06 04:00:00
Persistent=true
DeferReactivation=true

[Install]
WantedBy=timers.target
`;
    for (const deferReactivation of [true, false]) {
        const file = serializeTimer(service, taskName, rules, deferReactivation);
        assert.strictEqual(file.name, stem + ".timer");
        assert.strictEqual(file.content, deferReactivation ? expected : expected.replace("DeferReactivation=true\n", ""));
        const parsed = parseTimer(service, file);
        assert.deepEqual(parsed, { taskName, rules, deferReactivation });
        assert.deepEqual(serializeTimer(service, taskName, parsed.rules, parsed.deferReactivation), file);
    }
});

QUnit.test("normalize active fields without changing weekday input or storing UI state", assert => {
    const weekdays = Object.freeze(["Sun", "Tue", "Mon"]);
    const rule = { ...weekly, id: 42, weekdays, time: "7:05", minute: "", day: "" };
    const file = serializeTimer(service, taskName, [rule], true);
    assert.true(file.content.includes("OnCalendar=Mon,Tue,Sun *-*-* 07:05:00\n"));
    const normalized = { ...weekly, weekdays: ["Mon", "Tue", "Sun"], time: "07:05" };
    assert.deepEqual(parseTimer(service, file).rules, [normalized]);
    assert.deepEqual(file, serializeTimer(service, taskName, [normalized], true));
});

QUnit.test("boundary values, short months and overlapping schedules are allowed", assert => {
    const rules = [
        ...[0, 1, 59].map(minute => ({ frequency: "hourly", minute })),
        { ...daily, time: "00:00" },
        { ...weekly, weekdays: ["Mon"], time: "00:00" },
        { ...weekly, weekdays: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"], time: "00:00" },
        ...[1, 29, 30, 31].map(day => ({ frequency: "monthly", day, time: "23:59" })),
    ];
    const file = serializeTimer(service, taskName, rules, false);
    assert.true(file.content.includes("OnCalendar=*-*-* *:00:00\n"));
    assert.true(file.content.includes("OnCalendar=*-*-* *:59:00\n"));
    assert.deepEqual(parseTimer(service, file).rules, rules);
});

QUnit.test("reject malformed schedules and arbitrary calendar input", assert => {
    const invalid = [
        null, {}, "hourly", { frequency: "manual" }, { ...daily, frequency: "yearly" }, { OnCalendar: "daily" },
        ...["", "1", -1, 0.5, 60, NaN, Infinity].map(minute => ({ frequency: "hourly", minute })),
        ...["", "6", 0, 32, 1.5, null].map(day => ({ frequency: "monthly", day, time: "02:00" })),
        ...["", "2:0", "24:00", "12:60", "02:00:00", "02:00 UTC", "02:00\nUnit=x.service", ["02:00"], null]
                .map(time => ({ ...daily, time })),
        ...[[], "Mon", null, ["Mon", "Mon"], ["Sun", "bad"], ["Mon,Tue"], ["Mon..Fri"], ["Wed", 1]]
                .map(weekdays => ({ ...weekly, weekdays })),
    ];
    for (const rule of invalid)
        assert.throws(() => serializeTimer(service, taskName, [daily, rule], true), JSON.stringify(rule));
    assert.throws(() => serializeTimer(service, taskName, null, true));
    assert.throws(() => serializeTimer(service, taskName, [daily], "false"));
});

QUnit.test("form validation uses the same normalized schedules as timer publication", assert => {
    assert.strictEqual(scheduleIssue([]), null);
    assert.strictEqual(scheduleIssue([daily, weekly]), null);
    assert.strictEqual(scheduleIssue([daily, { ...weekly, weekdays: [] }]), "incomplete");
    assert.strictEqual(scheduleIssue([{ ...daily, time: "24:00" }]), "incomplete");
    assert.strictEqual(scheduleIssue([daily, { ...daily, time: "2:00" }]), "duplicate");
    assert.strictEqual(scheduleIssue([weekly, { ...weekly, weekdays: ["Tue", "Mon"] }]), "duplicate");
});

QUnit.test("reject duplicate rules after normalization", assert => {
    for (const pair of [
        [daily, { ...daily, id: 5, time: "2:00" }],
        [weekly, { ...weekly, weekdays: ["Tue", "Mon"] }],
        [{ frequency: "hourly", minute: 0 }, { frequency: "hourly", minute: 0 }],
        [{ frequency: "monthly", day: 6, time: "04:00" }, { frequency: "monthly", day: 6, time: "4:00" }],
    ])
        assert.throws(() => serializeTimer(service, taskName, pair, false), /Duplicate schedule/);
});

QUnit.test("verify same-stem association and reject unexpected service names", assert => {
    const file = serializeTimer(service, taskName, [daily], true);
    for (const name of [file.name.replace("5d9a", "abcd"), service, "/tmp/" + file.name, "other.timer"])
        assert.throws(() => parseTimer(service, { ...file, name }));
    for (const name of [file.name, "other.service", "cockpit-rsync-bad.service", "../" + service])
        assert.throws(() => serializeTimer(name, taskName, [daily], true));
});

QUnit.test("reject modified files, unknown directives and noncanonical expressions", assert => {
    const file = serializeTimer(service, taskName, [weekly], true);
    for (const invalid of ["", " name", "name ", "name\\", "name\nAfter=x.service"])
        assert.throws(() => serializeTimer(service, invalid, [weekly], true), /Invalid task name/);
    const line = "OnCalendar=Mon,Tue *-*-* 21:00:00";
    const invalid = [
        file.content.replace("Managed", "Modified"),
        file.content.replace("Format: 1", "Format: 2"),
        file.content.replace("[Unit]\n", ""),
        file.content.replace("%%h", "%h"),
        file.content.replace(/^Description=.*$/m, "Description="),
        file.content.replace("[Unit]", "[Unit]\nDescription=Extra"),
        file.content.replace("[Unit]", "[Unit]\nAfter=other.service"),
        file.content.replace("[Timer]", "[Service]"),
        file.content.replace("Persistent=true", "Persistent=false"),
        file.content.replace("DeferReactivation=true", "DeferReactivation=false"),
        file.content.replace("timers.target", "default.target"),
        file.content.trimEnd(),
        file.content + "# edited\n",
        ...["Unit=other.service", "AccuracySec=1s", "OnActiveSec=1h", "Persistent=true", line]
                .map(extra => file.content.replace(line, line + "\n" + extra)),
        ...["", "hourly", "Mon..Fri *-*-* 21:00:00", "Tue,Mon *-*-* 21:00:00", "Mon,Mon *-*-* 21:00:00",
            "*-*-* 02:00:01", "*-*-* 24:00:00", "*-*-* *:60:00", "*-*-32 04:00:00", "*-*-* 02:00:00 UTC"]
                .map(value => file.content.replace(line, "OnCalendar=" + value)),
    ];
    for (const content of invalid)
        assert.throws(() => parseTimer(service, { ...file, content }), content);
});
