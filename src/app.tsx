/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2017 Red Hat, Inc.
 */

import React from 'react';
import { Button } from '@patternfly/react-core/dist/esm/components/Button/index.js';
import { EmptyState, EmptyStateBody, EmptyStateFooter } from '@patternfly/react-core/dist/esm/components/EmptyState/index.js';
import { Page, PageSection } from '@patternfly/react-core/dist/esm/components/Page/index.js';
import { Title } from '@patternfly/react-core/dist/esm/components/Title/index.js';
import { SyncAltIcon } from '@patternfly/react-icons/dist/esm/icons/sync-alt-icon.js';

import cockpit from 'cockpit';

const _ = cockpit.gettext;

export const Application = () => (
    <Page className='pf-m-no-sidebar'>
        <PageSection hasBodyWrapper={false}>
            <Title headingLevel="h1">{_("rsync")}</Title>
        </PageSection>
        <PageSection isFilled hasBodyWrapper={false}>
            <EmptyState isFullHeight icon={SyncAltIcon} headingLevel="h2" titleText={_("No rsync jobs created in Cockpit")}>
                <EmptyStateBody>
                    {_("Create a job to synchronize files from one or more sources to a destination.")}
                </EmptyStateBody>
                <EmptyStateFooter>
                    <Button variant="primary" isDisabled>{_("Create job")}</Button>
                </EmptyStateFooter>
            </EmptyState>
        </PageSection>
    </Page>
);
