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
import { Page, PageSection } from '@patternfly/react-core/dist/esm/components/Page/index.js';
import { Spinner } from '@patternfly/react-core/dist/esm/components/Spinner/index.js';
import { Tab, Tabs, TabTitleText } from '@patternfly/react-core/dist/esm/components/Tabs/index.js';
import { Title } from '@patternfly/react-core/dist/esm/components/Title/index.js';
import { Bullseye } from '@patternfly/react-core/dist/esm/layouts/Bullseye/index.js';
import { Stack } from '@patternfly/react-core/dist/esm/layouts/Stack/index.js';
import { EllipsisVIcon } from '@patternfly/react-icons/dist/esm/icons/ellipsis-v-icon.js';
import { ServerIcon } from '@patternfly/react-icons/dist/esm/icons/server-icon.js';
import { SyncAltIcon } from '@patternfly/react-icons/dist/esm/icons/sync-alt-icon.js';
import { ActionsColumn } from '@patternfly/react-table';

import cockpit from 'cockpit';
import { ListingTable } from 'cockpit-components-table.jsx';
import { usePageLocation } from 'hooks';

import { ConnectionFormPage } from './add-connection.jsx';
import { listConnections, type Connection, type ConnectionList, type SaveConnectionResult } from './connections.js';
import { CreateTaskPage } from './create-task.jsx';
import { listTasks, type SaveTaskResult } from './task-storage.js';

const _ = cockpit.gettext;

export const Application = () => {
    const { path } = usePageLocation();
    const route = path.join("/");
    const editing = path[0] === "connections" && path[path.length - 1] === "edit";
    const [result, setResult] = useState<SaveConnectionResult | null>(null);
    const [taskResult, setTaskResult] = useState<SaveTaskResult | null>(null);

    useEffect(() => {
        if (route !== "connections")
            setResult(null);
        if (route !== "")
            setTaskResult(null);
    }, [route]);

    const handleSaved = (saved: SaveConnectionResult) => {
        setResult(saved);
        cockpit.location.go("/connections");
    };

    const handleTaskSaved = (saved: SaveTaskResult) => {
        setTaskResult(saved);
        cockpit.location.go("/");
    };

    return (
        <Page className='pf-m-no-sidebar'>
            {route === "connections/add"
                ? <ConnectionFormPage onSaved={handleSaved} />
                : editing
                    ? <EditConnection key={route} id={path.length === 3 ? path[1] : ""} onSaved={handleSaved} />
                    : route === "tasks/add"
                        ? <CreateTaskPage onSaved={handleTaskSaved} />
                        : <Overview activeTab={route === "connections" ? "connections" : "tasks"} result={result} taskResult={taskResult} />}
        </Page>
    );
};

const Overview = ({ activeTab, result, taskResult }: {
    activeTab: string;
    result: SaveConnectionResult | null;
    taskResult: SaveTaskResult | null;
}) => (
    <>
        <PageSection hasBodyWrapper={false}>
            <Title headingLevel="h1">{_("rsync")}</Title>
        </PageSection>
        <PageSection isFilled hasBodyWrapper={false}>
            <Stack>
                <Tabs
                    activeKey={activeTab}
                    onSelect={(_, key) => cockpit.location.go(key === "connections" ? "/connections" : "/")}
                    aria-label={_("rsync")}
                >
                    <Tab eventKey="tasks" title={<TabTitleText>{_("Tasks")}</TabTitleText>} className="pf-m-fill">
                        {activeTab === "tasks" && <Tasks result={taskResult} />}
                    </Tab>
                    <Tab eventKey="connections" title={<TabTitleText>{_("Connections")}</TabTitleText>} className="pf-m-fill">
                        {activeTab === "connections" && <Connections result={result} />}
                    </Tab>
                </Tabs>
            </Stack>
        </PageSection>
    </>
);

const Tasks = ({ result }: { result: SaveTaskResult | null }) => {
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
                    columns={[{ title: _("Name"), header: true }, _("Source"), _("Destination")]}
                    rows={tasks.map(task => ({
                        props: { key: task.id },
                        columns: [
                            { title: task.name, props: wrap },
                            { title: task.sources.join("\n"), props: wrap },
                            { title: task.destination, props: wrap },
                        ]
                    }))}
                />}
            </Card>
        </Stack>
    );
};

function useConnections() {
    const [list, setList] = useState<ConnectionList | null>();

    useEffect(() => {
        let active = true;
        listConnections().then(
            result => { if (active) setList(result); },
            () => { if (active) setList(null); }
        );
        return () => { active = false };
    }, []);

    return list;
}

const EditConnection = ({ id, onSaved }: { id: string, onSaved: (result: SaveConnectionResult) => void }) => {
    const list = useConnections();
    const connection = list?.connections.find(item => item.id === id);
    if (connection)
        return <ConnectionFormPage connection={connection} onSaved={onSaved} />;

    if (list === undefined)
        return <PageSection><Spinner aria-label={_("Loading connections")} /></PageSection>;

    return (
        <PageSection>
            <Stack hasGutter>
                <Alert isInline variant="danger" title={_("This connection does not exist or could not be loaded.")} />
                <Button variant="link" onClick={() => cockpit.location.go("/connections")}>{_("Connections")}</Button>
            </Stack>
        </PageSection>
    );
};

const Connections = ({ result }: { result: SaveConnectionResult | null }) => {
    const list = useConnections();
    if (list === undefined)
        return <EmptyState isFullHeight icon={Spinner} headingLevel="h2" titleText={_("Loading connections")} />;

    const add = (
        <Button variant="primary" onClick={() => cockpit.location.go("/connections/add")}>
            {_("Add connection")}
        </Button>
    );
    const saved = result && list?.connections.some(connection => connection.id === result.id);
    const warnings = result && "warnings" in result ? result.warnings : [];

    if (list && !list.connections.length && !list.errors.length && !result) {
        return (
            <EmptyState isFullHeight icon={ServerIcon} headingLevel="h2" titleText={_("No connections")}>
                <EmptyStateBody>
                    {_("Add a connection to a remote machine to use it in synchronization tasks.")}
                </EmptyStateBody>
                <EmptyStateFooter>{add}</EmptyStateFooter>
            </EmptyState>
        );
    }

    return (
        <Stack hasGutter>
            {result && !saved &&
            <Alert isInline variant="warning" title={_("The connection was saved but could not be verified. Check the list before adding it again.")} />}
            {warnings.includes("cleanup-failed") &&
            <Alert isInline variant="warning" title={_("The connection was saved, but its temporary file could not be removed.")} />}
            {warnings.includes("durability-uncertain") &&
            <Alert isInline variant="warning" title={_("The connection was saved, but it may not survive a system crash.")} />}
            {!list && <Alert isInline variant="danger" title={_("Could not load connections. Check access to your configuration directory.")} />}
            {list && list.errors.length > 0 &&
            <Alert isInline variant="warning" title={_("Some connection profiles are invalid or unreadable.")} />}
            {list &&
            <Card isPlain>
                <CardHeader actions={{ actions: add }}>
                    <CardTitle component="h2">{_("Connections")}</CardTitle>
                </CardHeader>
                {list.connections.length > 0 &&
                <ListingTable
                    aria-label={_("Connections")}
                    variant="compact"
                    columns={[
                        { title: _("Name"), header: true }, _("Type"), _("Host"), _("Port"), _("User"),
                        { title: "", props: { screenReaderText: _("Actions") } }
                    ]}
                    rows={list.connections.map((connection: Connection) => ({
                        props: { key: connection.id },
                        columns: [
                            connection.name, _("SSH"), connection.host, connection.port ?? _("Default"),
                            connection.user ?? _("SSH configuration"),
                            {
                                props: { isActionCell: true },
                                title: (
                                    <ActionsColumn
                                        actionsToggle={({ toggleRef, onToggle, isOpen }) => (
                                            <MenuToggle
                                                ref={toggleRef} variant="plain" icon={<EllipsisVIcon />}
                                                aria-label={cockpit.format(_("Actions for $0"), connection.name)}
                                                onClick={onToggle} isExpanded={isOpen}
                                            />
                                        )}
                                        items={[
                                            { title: _("Edit"), onClick: () => cockpit.location.go(["connections", connection.id, "edit"]) },
                                            { title: _("Delete"), isDisabled: true }
                                        ]}
                                    />
                                )
                            }
                        ]
                    }))}
                />}
            </Card>}
        </Stack>
    );
};
