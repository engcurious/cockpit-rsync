/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2017 Red Hat, Inc.
 */

import React, { useEffect, useState } from 'react';
import { Page, PageSection } from '@patternfly/react-core/dist/esm/components/Page/index.js';
import { Tab, Tabs, TabTitleText } from '@patternfly/react-core/dist/esm/components/Tabs/index.js';
import { Title } from '@patternfly/react-core/dist/esm/components/Title/index.js';
import { Stack } from '@patternfly/react-core/dist/esm/layouts/Stack/index.js';

import cockpit from 'cockpit';
import { WithDialogs } from 'dialogs';
import { usePageLocation } from 'hooks';

import { ConnectionFormPage } from './connections/connection-form.jsx';
import { Connections, EditConnection } from './connections/connection-list.jsx';
import type { SaveConnectionResult } from './connections/connections.js';
import { SHOW_CONNECTIONS } from './features.js';
import { TaskFormPage } from './tasks/task-form.jsx';
import { Tasks } from './tasks/task-list.jsx';
import type { SaveTaskResult } from './tasks/task-storage.js';

const _ = cockpit.gettext;

export const Application = () => {
    const { path } = usePageLocation();
    const route = path.join("/");
    const redirect = !SHOW_CONNECTIONS && (route === "connections" || route.startsWith("connections/"));
    const editing = path[path.length - 1] === "edit";
    const editId = path.length === 3 ? path[1] : "";
    const [result, setResult] = useState<SaveConnectionResult | null>(null);
    const [taskResult, setTaskResult] = useState<SaveTaskResult | null>(null);

    useEffect(() => {
        if (redirect)
            cockpit.location.replace("/");
        if (route !== "connections")
            setResult(null);
        if (route !== "")
            setTaskResult(null);
    }, [redirect, route]);

    if (redirect)
        return null;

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
                : editing && path[0] === "connections"
                    ? <EditConnection key={route} id={editId} onSaved={handleSaved} />
                    : route === "tasks/add" || (editing && path[0] === "tasks")
                        ? <TaskFormPage key={route} id={editing ? editId : null} onSaved={handleTaskSaved} />
                        : <Overview activeTab={route === "connections" ? "connections" : "tasks"} result={result} taskResult={taskResult} />}
        </Page>
    );
};

const Overview = ({ activeTab, result, taskResult }: {
    activeTab: string;
    result: SaveConnectionResult | null;
    taskResult: SaveTaskResult | null;
}) => {
    const tasks = <WithDialogs><Tasks result={taskResult} /></WithDialogs>;
    const content = SHOW_CONNECTIONS
        ? (
            <Stack>
                <Tabs
                    activeKey={activeTab}
                    onSelect={(_, key) => cockpit.location.go(key === "connections" ? "/connections" : "/")}
                    aria-label={_("rsync")}
                >
                    <Tab eventKey="tasks" title={<TabTitleText>{_("Tasks")}</TabTitleText>} className="pf-m-fill">
                        {activeTab === "tasks" && tasks}
                    </Tab>
                    <Tab eventKey="connections" title={<TabTitleText>{_("Connections")}</TabTitleText>} className="pf-m-fill">
                        {activeTab === "connections" && <Connections result={result} />}
                    </Tab>
                </Tabs>
            </Stack>
        )
        : tasks;

    return (
        <>
            <PageSection hasBodyWrapper={false}>
                <Title headingLevel="h1">{_("rsync")}</Title>
            </PageSection>
            <PageSection isFilled hasBodyWrapper={false}>
                {content}
            </PageSection>
        </>
    );
};
