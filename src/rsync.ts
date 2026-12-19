// SPDX-License-Identifier: LGPL-2.1-or-later

import * as python from "python";
import rsync_py from "./rsync.py";

export interface PreviewRequest {
    sources: string[];
    destination: string;
    recursive: boolean;
    times: boolean;
    perms: boolean;
    links: boolean;
}

type Change = "newFiles" | "updatedFiles" | "newDirectories" | "metadataChanges" | "symbolicLinks";

export interface PreviewResult {
    summary: Record<Change | "total", number>;
    entries: { path: string; change: Change; size?: number }[];
    truncated: boolean;
    command: string[];
}

export interface PreviewError {
    error: "invalid-request" | "invalid-path" | "not-directory" | "directory-error" | "recursive-required"
        | "overlap" | "unexpected-output" | "rsync-error" | "missing-rsync" | "execution-error" | "cancelled";
    detail?: string;
    status?: number | null;
}

export function preview(request: PreviewRequest) {
    const proc = python.spawn(rsync_py, [], { err: "message" }).input(JSON.stringify(request));
    const result: Promise<PreviewResult | PreviewError> = Promise.resolve(proc).then(out => JSON.parse(out));
    return { result, cancel: () => proc.close("cancelled") };
}
