/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2017 Red Hat, Inc.
 */

import React from 'react';
import { Button } from '@patternfly/react-core/dist/esm/components/Button/index.js';
import { EmptyState, EmptyStateBody, EmptyStateFooter } from '@patternfly/react-core/dist/esm/components/EmptyState/index.js';
import { Page, PageSection } from '@patternfly/react-core/dist/esm/components/Page/index.js';
import { Tab, Tabs, TabTitleText } from '@patternfly/react-core/dist/esm/components/Tabs/index.js';
import { Title } from '@patternfly/react-core/dist/esm/components/Title/index.js';
import { Stack } from '@patternfly/react-core/dist/esm/layouts/Stack/index.js';
import { ServerIcon } from '@patternfly/react-icons/dist/esm/icons/server-icon.js';
import { SyncAltIcon } from '@patternfly/react-icons/dist/esm/icons/sync-alt-icon.js';

import cockpit from 'cockpit';
import { usePageLocation } from 'hooks';

import { AddConnectionPage } from './add-connection.jsx';

const _ = cockpit.gettext;

export const Application = () => {
    const { path } = usePageLocation();
    const route = path.join("/");

    return (
        <Page className='pf-m-no-sidebar'>
            {route === "connections/add"
                ? <AddConnectionPage />
                : <Overview activeTab={route === "connections" ? "connections" : "tasks"} />}
        </Page>
    );
};

const Overview = ({ activeTab }: { activeTab: string }) => (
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
                        <EmptyState isFullHeight icon={ServerIcon} headingLevel="h2" titleText={_("No connections")}>
                            <EmptyStateBody>
                                {_("Add a connection to a remote machine to use it in synchronization tasks.")}
                            </EmptyStateBody>
                            <EmptyStateFooter>
                                <Button variant="primary" onClick={() => cockpit.location.go("/connections/add")}>
                                    {_("Add connection")}
                                </Button>
                            </EmptyStateFooter>
                        </EmptyState>
                    </Tab>
                </Tabs>
            </Stack>
        </PageSection>
    </>
);
