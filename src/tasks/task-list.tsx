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
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal/index.js';
import { Popover } from '@patternfly/react-core/dist/esm/components/Popover/index.js';
import { Spinner } from '@patternfly/react-core/dist/esm/components/Spinner/index.js';
import { Bullseye } from '@patternfly/react-core/dist/esm/layouts/Bullseye/index.js';
import { Flex } from '@patternfly/react-core/dist/esm/layouts/Flex/index.js';
import { Stack } from '@patternfly/react-core/dist/esm/layouts/Stack/index.js';
import { CheckCircleIcon } from '@patternfly/react-icons/dist/esm/icons/check-circle-icon.js';
import { EllipsisVIcon } from '@patternfly/react-icons/dist/esm/icons/ellipsis-v-icon.js';
import { ExclamationCircleIcon } from '@patternfly/react-icons/dist/esm/icons/exclamation-circle-icon.js';
import { ExclamationTriangleIcon } from '@patternfly/react-icons/dist/esm/icons/exclamation-triangle-icon.js';
import { OutlinedQuestionCircleIcon } from '@patternfly/react-icons/dist/esm/icons/outlined-question-circle-icon.js';
import { PlayIcon } from '@patternfly/react-icons/dist/esm/icons/play-icon.js';
import { StopIcon } from '@patternfly/react-icons/dist/esm/icons/stop-icon.js';
import { SyncAltIcon } from '@patternfly/react-icons/dist/esm/icons/sync-alt-icon.js';
import { ActionsColumn } from '@patternfly/react-table';
import '@patternfly/react-styles/css/utilities/Display/display.css';
import '@patternfly/react-styles/css/utilities/Spacing/spacing.css';

import cockpit from 'cockpit';
import { ListingTable } from 'cockpit-components-table.jsx';
import { useDialogs } from 'dialogs';

import { Preview } from '../rsync/preview.js';
import type { PreviewRequest } from '../rsync/rsync.js';
import { describeSchedule, scheduleSummary } from './schedule-format.js';
import { scheduleZone, useServerTime } from './task-time.js';
import { canRun, monitorTasks, systemd, type Status } from './task-execution.js';
import { deleteError } from './task-save.js';
import { canRemoveTimer, deleteTask } from './timer-lifecycle.js';
import { inspectTimer, listTasks, taskStorage, verifyStart, type SavedTask, type SaveTaskResult, type TaskTimer, type UnverifiedTask } from './task-storage.js';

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

const DeleteDialog = ({ name, scheduled, onDelete }: { name: string; scheduled: boolean; onDelete: () => Promise<void> }) => {
    const dialogs = useDialogs();
    const [pending, setPending] = useState(false);
    const submitting = useRef(false);
    const handleDelete = async () => {
        if (submitting.current)
            return;
        submitting.current = true;
        setPending(true);
        await onDelete();
        dialogs.close();
    };
    const message = scheduled
        ? _("This will permanently delete the task “$0” and its schedule.")
        : _("This will permanently delete the task “$0”.");

    return (
        <Modal
            isOpen variant="small" aria-labelledby="delete-title" aria-describedby="delete-description"
            elementToFocus="#delete-cancel" {...!pending && { onClose: dialogs.close }}
        >
            <ModalHeader title={_("Delete task?")} labelId="delete-title" />
            <ModalBody id="delete-description">
                <Stack hasGutter>
                    <p>{cockpit.format(message, name)}</p>
                    <p>{_("Source and destination files will remain unchanged.")}</p>
                </Stack>
            </ModalBody>
            <ModalFooter>
                <Button variant="danger" isLoading={pending} spinnerAriaLabel={_("Deleting task")} isAriaDisabled={pending} onClick={handleDelete}>
                    {_("Delete")}
                </Button>
                <Button id="delete-cancel" variant="link" isDisabled={pending} onClick={() => dialogs.close()}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};

export const Tasks = ({ result: savedResult }: { result: SaveTaskResult | null }) => {
    const dialogs = useDialogs();
    const [list, setList] = useState<Awaited<ReturnType<typeof listTasks>> | null>();
    const [statuses, setStatuses] = useState<Record<string, Status>>({});
    const [timers, setTimers] = useState<Record<string, TaskTimer | undefined>>({});
    const [generation, setGeneration] = useState(0);
    const serverTime = useServerTime();
    const execution = useRef<ReturnType<typeof monitorTasks>>();
    const [starting, setStarting] = useState<Record<string, boolean>>({});
    const [error, setError] = useState("");
    const [deleted, setDeleted] = useState<SavedTask | null>();
    const result = deleted === undefined ? savedResult : null;
    const createButton = useRef<HTMLButtonElement>(null);
    const tags = useRef(new WeakMap<SavedTask, string>());
    const remove = useRef<(task: SavedTask, tag: string, timer: TaskTimer) => Promise<void>>();

    useEffect(() => {
        if (deleted)
            createButton.current?.focus();
    }, [deleted]);

    useEffect(() => {
        let active = true;
        const bus = cockpit.dbus(systemd, { bus: "session" });
        const storage = taskStorage(bus);
        const monitor = monitorTasks(bus, (id, value) => setStatuses(previous => ({ ...previous, [id]: value })), {
            inspect: async id => inspectTimer(await storage, id),
            update: (id, timer) => setTimers(previous => ({ ...previous, [id]: timer })),
        });
        execution.current = monitor;
        const refresh = async () => {
            const [context] = await Promise.all([storage, monitor.ready]);
            if (active) {
                const tasks = await listTasks(snapshot => {
                    if (snapshot.tag)
                        tags.current.set(snapshot.task, snapshot.tag);
                    return monitor.verified(snapshot);
                }, context);
                if (active)
                    setList(tasks);
                return tasks;
            }
        };
        refresh().catch(() => { if (active) setList(null); });
        remove.current = async (task, tag, timer) => {
            if (!active)
                return;
            // Manager reload signals must not load the timer while we are unloading it.
            monitor.forget(task.id);
            let failure = "";
            try {
                await deleteTask(await storage, task, tag, timer);
            } catch (ex) {
                failure = deleteError(task.name, ex);
            }
            // Refresh on partial and uncertain outcomes before enabling another attempt.
            const tasks = await refresh().catch(() => null);
            if (!active)
                return;
            if (!tasks)
                setList(null);
            else if (!failure && tasks.some(item => item.id === task.id))
                failure = cockpit.format(_("Task $0 has changed or could not be verified. Reload the page."), task.name);
            setDeleted(failure ? null : task);
            setError(failure);
        };

        // A replacement user manager needs a fresh Subscribe and fresh unit snapshots.
        let owner: string | null | undefined;
        const ownerChanged = (_event: Event, name: string | null) => {
            if (owner !== undefined && owner !== name) {
                setStatuses({});
                setTimers({});
                setStarting({});
                if (name) {
                    setList(undefined);
                    setGeneration(value => value + 1);
                }
            }
            owner = name;
        };
        bus.addEventListener("owner", ownerChanged);
        return () => {
            active = false;
            execution.current = undefined;
            bus.removeEventListener("owner", ownerChanged);
            monitor.close();
        };
    }, [generation]);

    if (list === undefined)
        return <Bullseye><Spinner aria-label={_("Loading tasks")} /></Bullseye>;

    const create = <Button ref={createButton} variant="primary" onClick={() => cockpit.location.go("/tasks/add")}>{_("Create task")}</Button>;
    const empty = list?.length === 0 && !result;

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
        const tag = tags.current.get(task);
        const timer = timers[task.id];
        const confirmDelete = () => {
            const onDelete = remove.current;
            if (onDelete && tag && timer !== undefined && !dialogs.isActive())
                dialogs.show(<DeleteDialog name={task.name} scheduled={!!timer} onDelete={() => onDelete(task, tag, timer)} />);
        };
        return (
            <Flex
                justifyContent={{ default: "justifyContentFlexEnd" }} alignItems={{ default: "alignItemsCenter" }}
                flexWrap={{ md: "nowrap" }} spaceItems={{ default: "spaceItemsXs" }}
            >
                <Button
                    variant="secondary" size="sm" icon={stop ? <StopIcon /> : <PlayIcon />}
                    aria-label={cockpit.format(_("$0: $1"), label, task.name)}
                    isDisabled={stop ? value === "stopping" : disabled} onClick={() => execute(task, stop)}
                >
                    {label}
                </Button>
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
                        { title: _("Preview changes"), isDisabled: stop || starting[task.id], onClick: () => showPreview(task) },
                        { title: _("Edit"), isDisabled: disabled, onClick: () => cockpit.location.go(["tasks", task.id, "edit"]) },
                        { isSeparator: true },
                        {
                            title: _("Delete"),
                            isDanger: true,
                            onClick: confirmDelete,
                            isDisabled: disabled || value === "failed" || !tag || timer === undefined || (timer !== null && !canRemoveTimer(timer))
                        }
                    ]}
                />
            </Flex>
        );
    };

    const saved = result && list ? list.find(task => task.id === result.id) : result;
    return (
        <Stack hasGutter>
            {deleted && <Alert isInline isLiveRegion variant="success" title={cockpit.format(_("Task $0 deleted."), deleted.name)} />}
            {error && <Alert isInline isLiveRegion variant="danger" title={error} />}
            {result && (!saved || "error" in saved) &&
            <Alert isInline isLiveRegion variant="warning" title={_("The task was saved but could not be verified. Do not create it again.")}>
                <p>{cockpit.format(_("Task ID: $0"), result.id)}</p>
                {!saved && _("The saved task was not found in the task list.")}
            </Alert>}
            {saved && !("error" in saved) &&
            <Alert isInline isLiveRegion variant="success" title={cockpit.format(_("Task $0 saved."), saved.name)} />}
            {!list && <Alert isInline variant="danger" title={_("Could not load tasks. Check your systemd user session and configuration directory.")} />}
            {list && list.length > 0 && serverTime?.zone === null &&
            <Alert isInline variant="warning" title={_("The server’s time zone is unavailable. Next run and Created are shown in UTC.")} />}
            <Card isPlain isFullHeight={empty}>
                <CardHeader className="pf-v6-u-pt-0" actions={{ actions: !empty && create }}>
                    <Flex alignItems={{ default: "alignItemsCenter" }} spaceItems={{ default: "spaceItemsSm" }}>
                        <CardTitle component="h1">{_("Tasks")}</CardTitle>
                        <Popover
                            headerContent={_("File synchronization")} headerComponent="h2"
                            bodyContent={_("This application uses rsync to synchronize files and directories. Tasks can be run manually or automatically on a schedule.")}
                            closeBtnAriaLabel={_("Close")} position="bottom-start" maxWidth="min(20rem, 72vw)"
                        >
                            <Button
                                variant="plain" hasNoPadding icon={<OutlinedQuestionCircleIcon />}
                                aria-label={cockpit.format(_("Help for $0"), _("Tasks"))}
                            />
                        </Popover>
                    </Flex>
                </CardHeader>
                {empty &&
                <EmptyState isFullHeight icon={SyncAltIcon} headingLevel="h2" titleText={_("No tasks")}>
                    <EmptyStateBody>
                        {_("Create a task to synchronize files from one or more sources to a destination.")}
                    </EmptyStateBody>
                    <EmptyStateFooter>{create}</EmptyStateFooter>
                </EmptyState>}
                {list && list.length > 0 &&
                <ListingTable
                    aria-label={_("Tasks")}
                    variant="compact"
                    gridBreakPoint="grid-lg"
                    columns={[_("Name"), _("Status"), _("Next run"), { title: "", props: { "aria-label": _("Actions") } }]}
                    rows={list.map(task => {
                        const timer = timers[task.id];
                        const { label, next, severity } = scheduleSummary(timer);
                        const deadline = next && <time key="next" dateTime={next.toISOString()}>{serverTime?.timestamp.format(next) ?? "…"}</time>;
                        const unsupported = "error" in task;
                        return {
                            props: { key: task.id },
                            columns: [
                                <div key="name" className="task-summary">
                                    {unsupported
                                        ? <TaskProblem task={task} />
                                        : (
                                            <>
                                                <strong>{task.name}</strong>
                                                <DescriptionList isCompact orientation={{ sm: "horizontal" }} className="task-metadata">
                                                    <DescriptionListGroup>
                                                        <DescriptionListTerm>{_("Source")}</DescriptionListTerm>
                                                        <DescriptionListDescription>{task.sources.join("\n")}</DescriptionListDescription>
                                                    </DescriptionListGroup>
                                                    <DescriptionListGroup>
                                                        <DescriptionListTerm>{_("Destination")}</DescriptionListTerm>
                                                        <DescriptionListDescription>{task.destination}</DescriptionListDescription>
                                                    </DescriptionListGroup>
                                                    <DescriptionListGroup className="pf-v6-u-mt-md">
                                                        <DescriptionListTerm>{_("Created")}</DescriptionListTerm>
                                                        <DescriptionListDescription>
                                                            <time dateTime={task.created}>{serverTime?.timestamp.format(new Date(task.created)) ?? "…"}</time>
                                                        </DescriptionListDescription>
                                                    </DescriptionListGroup>
                                                    {timer &&
                                                    <DescriptionListGroup>
                                                        <DescriptionListTerm>{_("Schedule")}</DescriptionListTerm>
                                                        <DescriptionListDescription>
                                                            {timer.rules.map((rule, i) => <div key={i}>{describeSchedule(rule)}</div>)}
                                                            <div>{scheduleZone(serverTime?.zone)}</div>
                                                        </DescriptionListDescription>
                                                    </DescriptionListGroup>}
                                                </DescriptionList>
                                            </>
                                        )}
                                </div>,
                                unsupported
                                    ? <span key="status" role="img" aria-label={_("Not available")}>&mdash;</span>
                                    : <TaskStatus key="status" value={statuses[task.id]} />,
                                severity && !unsupported
                                    ? (
                                        <span key="next">
                                            <Icon status={severity}>{severity === "danger" ? <ExclamationCircleIcon /> : <ExclamationTriangleIcon />}</Icon> {label}
                                            {deadline && <> {deadline}</>}
                                        </span>
                                    )
                                    : deadline ?? (timer === null || timer?.activeState === "active" ? "—" : label),
                                // Let actions use the empty label's space in the responsive grid.
                                unsupported ? "" : { title: actions(task), props: { className: "pf-v6-u-display-table-cell" } },
                            ],
                        };
                    })}
                />}
            </Card>
        </Stack>
    );
};
