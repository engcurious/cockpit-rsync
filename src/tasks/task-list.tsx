/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2017 Red Hat, Inc.
 */

import React, { useEffect, useState } from 'react';
import { Alert } from '@patternfly/react-core/dist/esm/components/Alert/index.js';
import { Button } from '@patternfly/react-core/dist/esm/components/Button/index.js';
import { Card, CardHeader, CardTitle } from '@patternfly/react-core/dist/esm/components/Card/index.js';
import { EmptyState, EmptyStateBody, EmptyStateFooter } from '@patternfly/react-core/dist/esm/components/EmptyState/index.js';
import { MenuToggle } from '@patternfly/react-core/dist/esm/components/MenuToggle/index.js';
import { Spinner } from '@patternfly/react-core/dist/esm/components/Spinner/index.js';
import { Bullseye } from '@patternfly/react-core/dist/esm/layouts/Bullseye/index.js';
import { Stack } from '@patternfly/react-core/dist/esm/layouts/Stack/index.js';
import { EllipsisVIcon } from '@patternfly/react-icons/dist/esm/icons/ellipsis-v-icon.js';
import { SyncAltIcon } from '@patternfly/react-icons/dist/esm/icons/sync-alt-icon.js';
import { ActionsColumn } from '@patternfly/react-table';

import cockpit from 'cockpit';
import { ListingTable } from 'cockpit-components-table.jsx';
import { useDialogs } from 'dialogs';

import { Preview } from '../rsync/preview.js';
import type { PreviewRequest } from '../rsync/rsync.js';
import { listTasks, type SaveTaskResult } from './task-storage.js';

const _ = cockpit.gettext;

export const Tasks = ({ result }: { result: SaveTaskResult | null }) => {
    const dialogs = useDialogs();
    const [list, setList] = useState<Awaited<ReturnType<typeof listTasks>> | null>();

    useEffect(() => {
        let active = true;
        listTasks().then(
            tasks => { if (active) setList(tasks); },
            () => { if (active) setList(null); }
        );
        return () => { active = false };
    }, []);

    if (list === undefined)
        return <Bullseye><Spinner aria-label={_("Loading tasks")} /></Bullseye>;

    const create = <Button variant="primary" onClick={() => cockpit.location.go("/tasks/add")}>{_("Create task")}</Button>;
    if (list && !list.length && !result) {
        return (
            <EmptyState isFullHeight icon={SyncAltIcon} headingLevel="h2" titleText={_("No tasks")}>
                <EmptyStateBody>
                    {_("Create a task to synchronize files from one or more sources to a destination.")}
                </EmptyStateBody>
                <EmptyStateFooter>{create}</EmptyStateFooter>
            </EmptyState>
        );
    }

    const showPreview = ({ sources, destination, recursive, times, perms, links }: PreviewRequest) => {
        if (!dialogs.isActive())
            dialogs.show(<Preview request={{ sources, destination, recursive, times, perms, links }} />);
    };

    const tasks = list?.flatMap(task => "error" in task ? [] : [task]);
    const saved = result && list ? list.find(task => task.id === result.id) : result;
    const wrap = { modifier: "breakWord", style: { whiteSpace: "pre-wrap" } } as const;
    return (
        <Stack hasGutter>
            {result && (!saved || "error" in saved) &&
            <Alert isInline isLiveRegion variant="warning" title={_("The task was saved but could not be verified. Do not create it again.")}>
                <p>{cockpit.format(_("Task ID: $0"), result.id)}</p>
                {saved ? saved.error : _("The saved task was not found in the task list.")}
            </Alert>}
            {saved && !("error" in saved) &&
            <Alert isInline isLiveRegion variant="success" title={cockpit.format(_("Task $0 saved."), saved.name)} />}
            {!list && <Alert isInline variant="danger" title={_("Could not load tasks. Check your systemd user session and configuration directory.")} />}
            {list?.map(task => "error" in task && task.id !== result?.id &&
                <Alert key={task.id} isInline variant="warning" title={cockpit.format(_("Could not verify task $0."), task.id)}>
                    {task.error}
                </Alert>)}
            <Card isPlain>
                <CardHeader actions={{ actions: create }}>
                    <CardTitle component="h2">{_("Tasks")}</CardTitle>
                </CardHeader>
                {tasks && tasks.length > 0 &&
                <ListingTable
                    aria-label={_("Tasks")}
                    variant="compact"
                    columns={[
                        { title: _("Name"), header: true }, _("Source"), _("Destination"),
                        { title: "", props: { screenReaderText: _("Actions") } }
                    ]}
                    rows={tasks.map(task => ({
                        props: { key: task.id },
                        columns: [
                            { title: task.name, props: wrap },
                            { title: task.sources.join("\n"), props: wrap },
                            { title: task.destination, props: wrap },
                            {
                                props: { isActionCell: true },
                                title: (
                                    <ActionsColumn
                                        rowData={{ actionProps: { shouldFocusToggleOnSelect: true } }}
                                        actionsToggle={({ toggleRef, onToggle, isOpen }) => (
                                            <MenuToggle
                                                ref={toggleRef} variant="plain" icon={<EllipsisVIcon />}
                                                aria-label={cockpit.format(_("Actions for $0"), task.name)}
                                                onClick={onToggle} isExpanded={isOpen}
                                            />
                                        )}
                                        items={[
                                            { title: _("Preview changes"), onClick: () => showPreview(task) },
                                            { title: _("Edit"), onClick: () => cockpit.location.go(["tasks", task.id, "edit"]) }
                                        ]}
                                    />
                                )
                            }
                        ]
                    }))}
                />}
            </Card>
        </Stack>
    );
};
