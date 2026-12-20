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
import { PageSection } from '@patternfly/react-core/dist/esm/components/Page/index.js';
import { Spinner } from '@patternfly/react-core/dist/esm/components/Spinner/index.js';
import { Stack } from '@patternfly/react-core/dist/esm/layouts/Stack/index.js';
import { EllipsisVIcon } from '@patternfly/react-icons/dist/esm/icons/ellipsis-v-icon.js';
import { ServerIcon } from '@patternfly/react-icons/dist/esm/icons/server-icon.js';
import { ActionsColumn } from '@patternfly/react-table';

import cockpit from 'cockpit';
import { ListingTable } from 'cockpit-components-table.jsx';

import { ConnectionFormPage } from './connection-form.jsx';
import { listConnections, type Connection, type ConnectionList, type SaveConnectionResult } from './connections.js';

const _ = cockpit.gettext;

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

export const EditConnection = ({ id, onSaved }: { id: string, onSaved: (result: SaveConnectionResult) => void }) => {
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

export const Connections = ({ result }: { result: SaveConnectionResult | null }) => {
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
