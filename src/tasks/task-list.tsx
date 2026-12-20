/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2017 Red Hat, Inc.
 */

import React, { useEffect, useRef, useState } from 'react';
import { Alert } from '@patternfly/react-core/dist/esm/components/Alert/index.js';
import { Button } from '@patternfly/react-core/dist/esm/components/Button/index.js';
import { Card, CardHeader, CardTitle } from '@patternfly/react-core/dist/esm/components/Card/index.js';
import {
    DescriptionList, DescriptionListDescription, DescriptionListGroup, DescriptionListTerm
} from '@patternfly/react-core/dist/esm/components/DescriptionList/index.js';
import { EmptyState, EmptyStateBody, EmptyStateFooter } from '@patternfly/react-core/dist/esm/components/EmptyState/index.js';
import { Icon } from '@patternfly/react-core/dist/esm/components/Icon/index.js';
import { MenuToggle } from '@patternfly/react-core/dist/esm/components/MenuToggle/index.js';
import { Popover } from '@patternfly/react-core/dist/esm/components/Popover/index.js';
import { Spinner } from '@patternfly/react-core/dist/esm/components/Spinner/index.js';
import { Bullseye } from '@patternfly/react-core/dist/esm/layouts/Bullseye/index.js';
import { Flex } from '@patternfly/react-core/dist/esm/layouts/Flex/index.js';
import { Grid, GridItem } from '@patternfly/react-core/dist/esm/layouts/Grid/index.js';
import { Stack } from '@patternfly/react-core/dist/esm/layouts/Stack/index.js';
import { CheckCircleIcon } from '@patternfly/react-icons/dist/esm/icons/check-circle-icon.js';
import { EllipsisVIcon } from '@patternfly/react-icons/dist/esm/icons/ellipsis-v-icon.js';
import { ExclamationCircleIcon } from '@patternfly/react-icons/dist/esm/icons/exclamation-circle-icon.js';
import { ExclamationTriangleIcon } from '@patternfly/react-icons/dist/esm/icons/exclamation-triangle-icon.js';
import { PlayIcon } from '@patternfly/react-icons/dist/esm/icons/play-icon.js';
import { StopIcon } from '@patternfly/react-icons/dist/esm/icons/stop-icon.js';
import { SyncAltIcon } from '@patternfly/react-icons/dist/esm/icons/sync-alt-icon.js';
import { ActionsColumn } from '@patternfly/react-table';

import cockpit from 'cockpit';
import { ListingTable } from 'cockpit-components-table.jsx';
import { useDialogs } from 'dialogs';
import { dateTime } from 'timeformat';

import { Preview } from '../rsync/preview.js';
import type { PreviewRequest } from '../rsync/rsync.js';
import { canRun, monitorTasks, systemd, type Status } from './task-execution.js';
import { listTasks, verifyStart, type SavedTask, type SaveTaskResult, type UnverifiedTask } from './task-storage.js';

const _ = cockpit.gettext;

const TaskStatus = ({ value }: { value?: Status }) => {
    switch (value) {
    case "running":
    case "stopping":
        return <><Spinner size="sm" aria-hidden="true" /> {value === "running" ? _("Running") : _("Stopping")}</>;
    case "completed":
        return <><Icon status="success"><CheckCircleIcon /></Icon> {_("Completed")}</>;
    case "failed":
        return <><Icon status="danger"><ExclamationCircleIcon /></Icon> {_("Failed")}</>;
    case "idle":
        return _("Idle");
    case "stopped":
        return _("Stopped");
    default:
        return _("Unknown");
    }
};

const TaskProblem = ({ task }: { task: UnverifiedTask }) => {
    const file = `cockpit-rsync-${task.id}.service`;
    const warning = task.severity === "warning";
    const title = warning ? _("Unsupported configuration") : _("Invalid configuration");
    return (
        <Flex flexWrap={{ default: "nowrap" }} spaceItems={{ default: "spaceItemsSm" }}>
            <Popover
                alertSeverityVariant={task.severity} alertSeverityScreenReaderText={warning ? _("Warning") : _("Error")}
                headerContent={title} bodyContent={task.error} footerContent={task.name && file}
                closeBtnAriaLabel={_("Close")} maxWidth="min(20rem, 66vw)"
            >
                <Button
                    variant="plain" hasNoPadding aria-label={cockpit.format(_("$0: $1"), title, task.name ?? file)}
                    icon={<Icon status={task.severity}>{warning ? <ExclamationTriangleIcon /> : <ExclamationCircleIcon />}</Icon>}
                />
            </Popover>
            <span>{task.name ?? file}</span>
        </Flex>
    );
};

export const Tasks = ({ result }: { result: SaveTaskResult | null }) => {
    const dialogs = useDialogs();
    const [list, setList] = useState<Awaited<ReturnType<typeof listTasks>> | null>();
    const [statuses, setStatuses] = useState<Record<string, Status>>({});
    const execution = useRef<ReturnType<typeof monitorTasks>>();
    const [starting, setStarting] = useState<Record<string, boolean>>({});
    const [error, setError] = useState("");

    useEffect(() => {
        let active = true;
        const monitor = monitorTasks(cockpit.dbus(systemd, { bus: "session" }), (id, value) =>
            setStatuses(previous => ({ ...previous, [id]: value })));
        execution.current = monitor;
        monitor.ready.then(() => active ? listTasks(monitor.verified) : null).then(
            tasks => { if (active) setList(tasks); },
            () => { if (active) setList(null); }
        );
        return () => {
            active = false;
            execution.current = undefined;
            monitor.close();
        };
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

    const execute = async (task: SavedTask, stop: boolean) => {
        const monitor = execution.current;
        if (!monitor)
            return;
        const { id, name } = task;
        setError("");
        try {
            if (stop) {
                await monitor.stop(id);
            } else {
                setStarting(previous => ({ ...previous, [id]: true }));
                await monitor.start(id, bus => verifyStart(bus, task));
            }
        } catch (ex) {
            if (execution.current !== monitor)
                return;
            const problem = ex && typeof ex === "object" && "problem" in ex ? ex.problem : null;
            if (problem === "invalid-task" && ex instanceof Error)
                setError(ex.message);
            else if (problem === "change-conflict" || problem === "unsupported-task" || problem === "not-found")
                setError(cockpit.format(_("Task $0 has changed or could not be verified. Reload the page."), name));
            else
                setError(cockpit.format(stop ? _("Could not stop task $0.") : _("Could not run task $0."), name));
        } finally {
            if (!stop && execution.current === monitor)
                setStarting(previous => ({ ...previous, [id]: false }));
        }
    };

    const actions = (task: SavedTask) => {
        const value = statuses[task.id];
        const stop = value === "running" || value === "stopping";
        const label = stop ? _("Stop") : _("Run now");
        const disabled = !canRun(value) || starting[task.id];
        return (
            <Flex alignItems={{ default: "alignItemsCenter" }} flexWrap={{ md: "nowrap" }} spaceItems={{ default: "spaceItemsXs" }}>
                <Button
                    variant="secondary" size="sm" icon={stop ? <StopIcon /> : <PlayIcon />}
                    aria-label={cockpit.format(_("$0: $1"), label, task.name)}
                    isDisabled={stop ? value === "stopping" : disabled} onClick={() => execute(task, stop)}
                >
                    {label}
                </Button>
                {!stop &&
                <ActionsColumn
                    rowData={{ actionProps: { shouldFocusToggleOnSelect: true } }}
                    actionsToggle={({ toggleRef, onToggle, isOpen }) => (
                        <MenuToggle
                            ref={toggleRef} variant="plain" size="sm" icon={<EllipsisVIcon />}
                            aria-label={cockpit.format(_("Actions for $0"), task.name)}
                            onClick={onToggle} isExpanded={isOpen}
                        />
                    )}
                    items={[
                        { title: _("Preview changes"), onClick: () => showPreview(task) },
                        { title: _("Edit"), isDisabled: disabled, onClick: () => cockpit.location.go(["tasks", task.id, "edit"]) }
                    ]}
                />}
            </Flex>
        );
    };

    const saved = result && list ? list.find(task => task.id === result.id) : result;
    return (
        <Stack hasGutter>
            {error && <Alert isInline isLiveRegion variant="danger" title={error} />}
            {result && (!saved || "error" in saved) &&
            <Alert isInline isLiveRegion variant="warning" title={_("The task was saved but could not be verified. Do not create it again.")}>
                <p>{cockpit.format(_("Task ID: $0"), result.id)}</p>
                {!saved && _("The saved task was not found in the task list.")}
            </Alert>}
            {saved && !("error" in saved) &&
            <Alert isInline isLiveRegion variant="success" title={cockpit.format(_("Task $0 saved."), saved.name)} />}
            {!list && <Alert isInline variant="danger" title={_("Could not load tasks. Check your systemd user session and configuration directory.")} />}
            <Card isPlain>
                <CardHeader actions={{ actions: create }}>
                    <CardTitle component="h2">{_("Tasks")}</CardTitle>
                </CardHeader>
                {list && list.length > 0 &&
                <ListingTable
                    aria-label={_("Tasks")}
                    variant="compact"
                    showHeader={false}
                    gridBreakPoint=""
                    columns={[_("Tasks")]}
                    rows={list.map((task, index) => ({
                        props: { key: task.id },
                        columns: [
                            <Grid key={task.id} className="task-summary">
                                <GridItem span={12} sm={4} md={5} lg={6} xl={7}>
                                    {"error" in task
                                        ? <TaskProblem task={task} />
                                        : <strong id={`simple-node${index}`}>{task.name}</strong>}
                                </GridItem>
                                <GridItem span={12} sm={3} lg={2}>
                                    <span className="pf-v6-screen-reader">{_("Status")}: </span>
                                    {"error" in task
                                        ? <span role="img" aria-label={_("Not available")}>&mdash;</span>
                                        : <TaskStatus value={statuses[task.id]} />}
                                </GridItem>
                                {!("error" in task) &&
                                <>
                                    <GridItem span={12} sm={5} md={4} xl={3}>{actions(task)}</GridItem>
                                    <GridItem span={12}>
                                        <DescriptionList isCompact orientation={{ sm: "horizontal" }} className="task-metadata">
                                            <DescriptionListGroup>
                                                <DescriptionListTerm>{_("Source")}</DescriptionListTerm>
                                                <DescriptionListDescription>{task.sources.join("\n")}</DescriptionListDescription>
                                            </DescriptionListGroup>
                                            <DescriptionListGroup>
                                                <DescriptionListTerm>{_("Destination")}</DescriptionListTerm>
                                                <DescriptionListDescription>{task.destination}</DescriptionListDescription>
                                            </DescriptionListGroup>
                                        </DescriptionList>
                                    </GridItem>
                                </>}
                            </Grid>
                        ],
                        expandedContent: !("error" in task) &&
                            <div className="task-details">
                                <DescriptionList isCompact orientation={{ sm: "horizontal" }} className="task-metadata">
                                    <DescriptionListGroup>
                                        <DescriptionListTerm>{_("Created")}</DescriptionListTerm>
                                        <DescriptionListDescription>
                                            <time dateTime={task.created}>{dateTime(new Date(task.created))}</time>
                                        </DescriptionListDescription>
                                    </DescriptionListGroup>
                                </DescriptionList>
                            </div>
                    }))}
                />}
            </Card>
        </Stack>
    );
};
