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

export interface PreviewProgress {
    total: number;
    fileBytes: number;
}

export interface PreviewResult {
    summary: PreviewProgress & Record<Change, number>;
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

export function preview(request: PreviewRequest, onProgress: (progress: PreviewProgress) => void) {
    const proc = python.spawn(rsync_py, [], { err: "message" }).input(JSON.stringify(request));
    proc.stream(chunk => {
        // Counts are cumulative. Consume through the latest complete update and leave the rest to Cockpit.
        const end = chunk.lastIndexOf("\n");
        if (end >= 0) {
            try {
                onProgress(JSON.parse(chunk.slice(chunk.lastIndexOf("\n", end - 1) + 1, end)));
            } catch (error) {
                if (!(error instanceof SyntaxError))
                    throw error;
                proc.close("protocol-error");
            }
        }
        return end + 1;
    });
    const result: Promise<PreviewResult | PreviewError> = Promise.resolve(proc).then(out => JSON.parse(out));
    return { result, cancel: () => proc.close("cancelled") };
}
