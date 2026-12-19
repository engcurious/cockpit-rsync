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
import { Stack } from '@patternfly/react-core/dist/esm/layouts/Stack/index.js';
import { EllipsisVIcon } from '@patternfly/react-icons/dist/esm/icons/ellipsis-v-icon.js';
import { ServerIcon } from '@patternfly/react-icons/dist/esm/icons/server-icon.js';
import { SyncAltIcon } from '@patternfly/react-icons/dist/esm/icons/sync-alt-icon.js';
import { ActionsColumn } from '@patternfly/react-table';

import cockpit from 'cockpit';
import { ListingTable } from 'cockpit-components-table.jsx';
import { usePageLocation } from 'hooks';

import { AddConnectionPage } from './add-connection.jsx';
import { listConnections, type Connection, type ConnectionList, type CreateConnectionResult } from './connections.js';

const _ = cockpit.gettext;

export const Application = () => {
    const { path } = usePageLocation();
    const route = path.join("/");
    const [created, setCreated] = useState<CreateConnectionResult | null>(null);

    useEffect(() => {
        if (route !== "connections")
            setCreated(null);
    }, [route]);

    const handleCreated = (result: CreateConnectionResult) => {
        setCreated(result);
        cockpit.location.go("/connections");
    };

    return (
        <Page className='pf-m-no-sidebar'>
            {route === "connections/add"
                ? <AddConnectionPage onCreated={handleCreated} />
                : <Overview activeTab={route === "connections" ? "connections" : "tasks"} created={created} />}
        </Page>
    );
};

const Overview = ({ activeTab, created }: { activeTab: string, created: CreateConnectionResult | null }) => (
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
                        <EmptyState isFullHeight icon={SyncAltIcon} headingLevel="h2" titleText={_("No rsync tasks created in Cockpit")}>
                            <EmptyStateBody>
                                {_("Create a task to synchronize files from one or more sources to a destination.")}
                            </EmptyStateBody>
                            <EmptyStateFooter>
                                <Button variant="primary" isDisabled>{_("Create task")}</Button>
                            </EmptyStateFooter>
                        </EmptyState>
                    </Tab>
                    <Tab eventKey="connections" title={<TabTitleText>{_("Connections")}</TabTitleText>} className="pf-m-fill">
                        {activeTab === "connections" && <Connections created={created} />}
                    </Tab>
                </Tabs>
            </Stack>
        </PageSection>
    </>
);

const Connections = ({ created }: { created: CreateConnectionResult | null }) => {
    const [list, setList] = useState<ConnectionList | null>();

    useEffect(() => {
        let active = true;
        listConnections().then(
            result => { if (active) setList(result); },
            () => { if (active) setList(null); }
        );
        return () => { active = false };
    }, []);

    if (list === undefined)
        return <EmptyState isFullHeight icon={Spinner} headingLevel="h2" titleText={_("Loading connections")} />;

    const add = (
        <Button variant="primary" onClick={() => cockpit.location.go("/connections/add")}>
            {_("Add connection")}
        </Button>
    );
    const saved = created && list?.connections.some(connection => connection.id === created.id);
    const warnings = created && "warnings" in created ? created.warnings : [];

    if (list && !list.connections.length && !list.errors.length && !created) {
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
            {created && !saved &&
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
                                            { title: _("Edit"), isDisabled: true },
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
