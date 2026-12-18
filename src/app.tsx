/*
 * SPDX-License-Identifier: LGPL-2.1-or-later
 *
 * Copyright (C) 2017 Red Hat, Inc.
 */

import React from 'react';
import { Page, PageSection } from '@patternfly/react-core/dist/esm/components/Page/index.js';
import { Title } from '@patternfly/react-core/dist/esm/components/Title/index.js';

import cockpit from 'cockpit';

const _ = cockpit.gettext;

export const Application = () => (
    <Page className='pf-m-no-sidebar'>
        <PageSection>
            <Title headingLevel="h1">{_("rsync")}</Title>
            <p>{_("File synchronization is not yet available.")}</p>
        </PageSection>
    </Page>
);
