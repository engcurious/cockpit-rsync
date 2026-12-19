// SPDX-License-Identifier: LGPL-2.1-or-later

import React, { useEffect, useState } from 'react';
import { Alert } from '@patternfly/react-core/dist/esm/components/Alert/index.js';
import { Button } from '@patternfly/react-core/dist/esm/components/Button/index.js';
import { CodeBlock, CodeBlockCode } from '@patternfly/react-core/dist/esm/components/CodeBlock/index.js';
import {
    DescriptionList, DescriptionListDescription, DescriptionListGroup, DescriptionListTerm
} from '@patternfly/react-core/dist/esm/components/DescriptionList/index.js';
import { ExpandableSection } from '@patternfly/react-core/dist/esm/components/ExpandableSection/index.js';
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal/index.js';
import { Spinner } from '@patternfly/react-core/dist/esm/components/Spinner/index.js';
import { Flex } from '@patternfly/react-core/dist/esm/layouts/Flex/index.js';
import { Stack } from '@patternfly/react-core/dist/esm/layouts/Stack/index.js';

import cockpit from 'cockpit';
import { ListingTable } from 'cockpit-components-table.jsx';
import { useDialogs } from 'dialogs';
import { dateFormatLang } from 'timeformat';
import { preview, type PreviewError, type PreviewProgress, type PreviewRequest, type PreviewResult } from './rsync.js';

const _ = cockpit.gettext;
const count = new Intl.NumberFormat(dateFormatLang()).format;

const ElapsedTime = () => {
    const [seconds, setSeconds] = useState(0);
    useEffect(() => {
        const start = performance.now();
        const timer = window.setInterval(() => setSeconds(Math.floor((performance.now() - start) / 1000)), 1000);
        return () => window.clearInterval(timer);
    }, []);

    const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60];
    return <span role="timer">{parts.map(n => String(n).padStart(2, "0")).join(":")}</span>;
};

const Checking = ({ total, fileBytes }: PreviewProgress) => (
    <Stack hasGutter>
        <Flex role="status" alignItems={{ default: "alignItemsCenter" }}>
            <Spinner size="md" aria-hidden="true" />
            {_("Checking for changes…")}
        </Flex>
        <DescriptionList isCompact columnModifier={{ md: "3Col" }}>
            <DescriptionListGroup>
                <DescriptionListTerm>{_("Changes detected")}</DescriptionListTerm>
                <DescriptionListDescription>{count(total)}</DescriptionListDescription>
            </DescriptionListGroup>
            <DescriptionListGroup>
                <DescriptionListTerm>{_("Size of new and updated files")}</DescriptionListTerm>
                <DescriptionListDescription>{cockpit.format_bytes(fileBytes)}</DescriptionListDescription>
            </DescriptionListGroup>
            <DescriptionListGroup>
                <DescriptionListTerm>{_("Elapsed time")}</DescriptionListTerm>
                <DescriptionListDescription><ElapsedTime /></DescriptionListDescription>
            </DescriptionListGroup>
        </DescriptionList>
    </Stack>
);

const errors = {
    "invalid-request": _("Invalid preview options."),
    "invalid-path": _("Enter absolute local paths."),
    "not-directory": _("The path is not a directory."),
    "directory-error": _("Cannot access the directory."),
    "recursive-required": _("Directory previews require Include subdirectories."),
    overlap: _("Source and destination directories must not overlap."),
    "unexpected-output": _("Unexpected or incomplete rsync output."),
    "rsync-error": _("Rsync could not complete the preview."),
    "missing-rsync": _("Rsync is not installed."),
    "execution-error": _("Cannot run the preview."),
    cancelled: _("Preview cancelled."),
};

const labels = {
    newFiles: _("New"),
    updatedFiles: _("Updated"),
    newDirectories: _("New directory"),
    metadataChanges: _("Metadata"),
    symbolicLinks: _("Symbolic link"),
};

const quote = (arg: string) => /^[a-zA-Z0-9_./=-]+$/.test(arg) ? arg : "'" + arg.split("'").join("'\\''") + "'";

const Results = ({ request, result }: { request: PreviewRequest; result: PreviewResult }) => {
    const { entries, summary, truncated, command } = result;
    const { total } = summary;
    const [expanded, setExpanded] = useState(false);
    return (
        <Stack hasGutter>
            <Alert isInline variant="info" title={_("This is a preview. No files have been modified.")} />
            <div>
                <strong>{_("Source")}</strong>
                {request.sources.map((path, i) => <CodeBlockCode key={i}>{path}</CodeBlockCode>)}
            </div>
            <div>
                <strong>{_("Destination")}</strong>
                <CodeBlockCode>{request.destination}</CodeBlockCode>
            </div>
            <p>{cockpit.format(_("Size of new and updated files: $0"), cockpit.format_bytes(summary.fileBytes))}</p>
            {total === 0 && <p>{_("No changes needed.")}</p>}
            {total > 0 && (
                <Stack hasGutter>
                    <Flex>
                        <strong>{cockpit.format(cockpit.ngettext("$0 change", "$0 changes", total), count(total))}</strong>
                        <span>{cockpit.format(_("New files: $0"), count(summary.newFiles))}</span>
                        <span>{cockpit.format(_("Updated files: $0"), count(summary.updatedFiles))}</span>
                        <span>{cockpit.format(_("New directories: $0"), count(summary.newDirectories))}</span>
                        <span>{cockpit.format(_("Metadata changes: $0"), count(summary.metadataChanges))}</span>
                        <span>{cockpit.format(_("Symbolic links: $0"), count(summary.symbolicLinks))}</span>
                    </Flex>
                    {truncated && <p>{cockpit.format(_("Showing the first $0 of $1 changes."), count(entries.length), count(total))}</p>}
                    <ListingTable
                        aria-label={_("Preview changes")} variant="compact"
                        columns={[_("Change"), _("Path"), _("Size")]}
                        rows={entries.map(({ change, path, size }, i) => ({
                            props: { key: i },
                            columns: [
                                labels[change], <CodeBlockCode key="path">{path}</CodeBlockCode>,
                                size === undefined ? "" : cockpit.format_bytes(size),
                            ],
                        }))}
                    />
                </Stack>
            )}
            <ExpandableSection toggleText={_("Rsync command")} isExpanded={expanded} onToggle={(_, open) => setExpanded(open)}>
                <CodeBlock><CodeBlockCode>{command.map(quote).join(" ")}</CodeBlockCode></CodeBlock>
            </ExpandableSection>
        </Stack>
    );
};

export const Preview = ({ request }: { request: PreviewRequest }) => {
    const { close: handleClose } = useDialogs();
    const [result, setResult] = useState<PreviewResult | PreviewError>();
    const [progress, setProgress] = useState<PreviewProgress>({ total: 0, fileBytes: 0 });
    useEffect(() => {
        const task = preview(request, setProgress);
        let active = true;
        const onVisibilityChange = () => {
            if (cockpit.hidden && !document.hidden) {
                active = false;
                task.cancel();
                setResult({ error: "cancelled" });
            }
        };
        cockpit.addEventListener("visibilitychange", onVisibilityChange);
        task.result.then(data => {
            if (active)
                setResult(data);
        }).catch(error => {
            if (active)
                setResult({ error: "execution-error", detail: cockpit.message(error) });
        })
                .finally(() => cockpit.removeEventListener("visibilitychange", onVisibilityChange));
        return () => {
            active = false;
            cockpit.removeEventListener("visibilitychange", onVisibilityChange);
            task.cancel();
        };
    }, [request]);

    return (
        <Modal isOpen variant="large" onClose={handleClose} aria-labelledby="preview-title">
            <ModalHeader title={_("Preview changes")} labelId="preview-title" />
            <ModalBody>
                {!result && <Checking {...progress} />}
                {result && "error" in result && (
                    <Alert isInline variant="danger" title={errors[result.error]}>
                        {result.status ? <p>{cockpit.format(_("Exit code: $0"), result.status)}</p> : null}
                        {result.detail}
                    </Alert>
                )}
                {result && "summary" in result && <Results request={request} result={result} />}
            </ModalBody>
            <ModalFooter>
                <Button variant="secondary" onClick={handleClose}>{result ? _("Close") : _("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};
