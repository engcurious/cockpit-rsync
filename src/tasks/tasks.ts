// SPDX-License-Identifier: LGPL-2.1-or-later

import type { PreviewRequest } from "../rsync/rsync.js";

export interface Task extends PreviewRequest {
    name: string;
}

const executable = "/usr/bin/rsync";
export const serviceFilename = /^cockpit-rsync-([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.service$/;
export const taskFormat = "2";
export const taskMarker = "# Managed by cockpit-rsync. Format: ";
const options = ["recursive", "times", "perms", "links"] as const;
const invalidText = /[\p{Cc}\p{Cs}]/u;

export const isValidTaskName = (name: string) =>
    Boolean(name) && name === name.trim() && !name.endsWith("\\") && !invalidText.test(name);
export const isValidTaskPath = (path: string) => path.startsWith("/") && !invalidText.test(path);

export function unitSection(name: string) {
    if (!isValidTaskName(name))
        throw new Error("Invalid task name");
    return `[Unit]\nDescription=${name.replace(/%/g, "%%")}\n\n`;
}

function taskArguments(task: Task): string[] {
    if (!task.recursive || options.some(key => typeof task[key] !== "boolean"))
        throw new Error("Invalid synchronization options");

    const paths = [...task.sources, task.destination];
    if (!task.sources.length || !paths.every(isValidTaskPath))
        throw new Error("Invalid local task paths");

    return [executable, ...options.filter(key => task[key]).map(key => "--" + key), "--", ...paths];
}

export function isValidCreated(created: string): boolean {
    const date = new Date(created);
    return /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(created) && Number.isFinite(date.getTime()) &&
        date.toISOString() === created.replace("Z", ".000Z");
}

export function serializeTask(task: Task, created: string): string {
    if (!isValidCreated(created))
        throw new Error("Invalid task creation timestamp");

    // The ':' prefix disables environment expansion, but systemd still expands '%' specifiers.
    const args = taskArguments(task).map((arg, i) => i > 0 && arg.startsWith("/")
        ? `"${arg.replace(/["\\]/g, "\\$&")}"`
        : arg);
    return `${taskMarker}${taskFormat}
# Created: ${created}

${unitSection(task.name)}[Service]
Type=oneshot
ExecStart=:${args.join(" ").replace(/%/g, "%%")}
`;
}

export function reconstructTask({ Description, Type, ExecStartEx }: {
    Description: string;
    Type: string;
    ExecStartEx: unknown;
}): Task {
    if (!isValidTaskName(Description))
        throw new Error("Invalid task name");
    if (Type !== "oneshot" || !Array.isArray(ExecStartEx) || ExecStartEx.length !== 1 || !Array.isArray(ExecStartEx[0]))
        throw new Error("Expected a single oneshot command");

    const [path, args, flags] = ExecStartEx[0];
    if (path !== executable || !Array.isArray(flags) || flags.length !== 1 || flags[0] !== "no-env-expand")
        throw new Error("Unsupported service command");
    if (!Array.isArray(args) || !args.every(arg => typeof arg === "string"))
        throw new Error("Invalid command arguments");

    const separator = args.indexOf("--");
    if (separator < 1 || args.length < separator + 3)
        throw new Error("Expected sources and destination after --");

    const switches = args.slice(1, separator);
    const task = {
        name: Description,
        sources: args.slice(separator + 1, -1),
        destination: args[args.length - 1],
        recursive: switches.includes("--recursive"),
        times: switches.includes("--times"),
        perms: switches.includes("--perms"),
        links: switches.includes("--links"),
    };
    const expected = taskArguments(task);
    if (expected.length !== args.length || expected.some((arg, i) => arg !== args[i]))
        throw new Error("Unsupported rsync arguments");
    return task;
}
