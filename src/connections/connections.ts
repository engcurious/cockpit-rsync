// SPDX-License-Identifier: LGPL-2.1-or-later

import * as python from "python";
import connections_py from "./connections.py";

export type NewConnection = {
    name: string;
    type: "ssh";
    host: string;
    port?: number;
    user?: string;
} & (
    | { authentication: "config"; identityFile?: never }
    | { authentication: "identity"; identityFile: string }
);

export type Connection = NewConnection & { id: string; version: 1 };

export interface ConnectionList {
    connections: Connection[];
    errors: {
        id: string | null;
        reason: "unsafe-filename" | "unreadable-file" | "unsafe-file" | "malformed-json"
            | "unsupported-version" | "invalid-profile";
    }[];
}

// A result with warnings was published. Reconcile by ID before considering a retry.
export type SaveConnectionResult = Connection | {
    id: string;
    warnings: ("cleanup-failed" | "durability-uncertain")[];
};

export async function createConnection(data: NewConnection): Promise<SaveConnectionResult> {
    const out = await python.spawn(connections_py, ["create"], { err: "message" })
            .input(JSON.stringify(data));
    return JSON.parse(out);
}

export async function updateConnection(original: Connection, data: NewConnection): Promise<SaveConnectionResult> {
    const out = await python.spawn(connections_py, ["update"], { err: "message" })
            .input(JSON.stringify({ original, data }));
    return JSON.parse(out);
}

export async function listConnections(): Promise<ConnectionList> {
    const out = await python.spawn(connections_py, ["list"], { err: "message" });
    return JSON.parse(out);
}
