// SPDX-License-Identifier: LGPL-2.1-or-later

import React, { useState } from 'react';
import { ActionList, ActionListItem } from '@patternfly/react-core/dist/esm/components/ActionList/index.js';
import { Breadcrumb, BreadcrumbItem } from '@patternfly/react-core/dist/esm/components/Breadcrumb/index.js';
import { Button } from '@patternfly/react-core/dist/esm/components/Button/index.js';
import { Form, FormGroup, FormHelperText, FormSection } from '@patternfly/react-core/dist/esm/components/Form/index.js';
import { FormSelect, FormSelectOption } from '@patternfly/react-core/dist/esm/components/FormSelect/index.js';
import { HelperText, HelperTextItem } from '@patternfly/react-core/dist/esm/components/HelperText/index.js';
import { PageBreadcrumb, PageSection } from '@patternfly/react-core/dist/esm/components/Page/index.js';
import { TextInput } from '@patternfly/react-core/dist/esm/components/TextInput/index.js';
import { Title } from '@patternfly/react-core/dist/esm/components/Title/index.js';

import cockpit from 'cockpit';

const _ = cockpit.gettext;

export const AddConnectionPage = () => {
    const [authentication, setAuthentication] = useState("config");

    return (
        <>
            <PageBreadcrumb hasBodyWrapper={false}>
                <Breadcrumb aria-label={_("Breadcrumb")}>
                    <BreadcrumbItem to="#/connections">{_("Connections")}</BreadcrumbItem>
                    <BreadcrumbItem isActive>{_("Add connection")}</BreadcrumbItem>
                </Breadcrumb>
            </PageBreadcrumb>
            <PageSection hasBodyWrapper={false}>
                <Title headingLevel="h1">{_("Add connection")}</Title>
            </PageSection>
            <PageSection isFilled hasBodyWrapper={false}>
                <Form isHorizontal isWidthLimited onSubmit={event => event.preventDefault()}>
                    <FormSection title={_("Connection details")} titleElement="h2">
                        <FormGroup label={_("Name")} fieldId="connection-name" isRequired>
                            <TextInput id="connection-name" isRequired />
                        </FormGroup>
                        <FormGroup label={_("Type")} fieldId="connection-type" isRequired>
                            <FormSelect id="connection-type" value="ssh" isRequired>
                                <FormSelectOption value="ssh" label="SSH" />
                                <FormSelectOption value="rsync" label={_("Rsync daemon")} isDisabled />
                            </FormSelect>
                        </FormGroup>
                        <FormGroup label={_("Host")} fieldId="connection-host" isRequired>
                            <TextInput id="connection-host" isRequired aria-describedby="connection-host-help" />
                            <FormHelperText>
                                <HelperText id="connection-host-help">
                                    <HelperTextItem>{_("Enter a hostname, IP address or SSH alias.")}</HelperTextItem>
                                </HelperText>
                            </FormHelperText>
                        </FormGroup>
                        <FormGroup label={_("Port")} fieldId="connection-port">
                            <TextInput id="connection-port" type="number" min={1} max={65535} placeholder={_("Default")} />
                        </FormGroup>
                        <FormGroup label={_("User")} fieldId="connection-user">
                            <TextInput id="connection-user" placeholder={_("Use SSH configuration")} />
                        </FormGroup>
                    </FormSection>
                    <FormSection title={_("Authentication")} titleElement="h2">
                        <FormGroup label={_("Method")} fieldId="connection-authentication">
                            <FormSelect
                                id="connection-authentication"
                                value={authentication}
                                onChange={(_, value) => setAuthentication(value)}
                            >
                                <FormSelectOption value="config" label={_("SSH configuration")} />
                                <FormSelectOption value="identity" label={_("SSH identity file")} />
                                <FormSelectOption value="password" label={_("Password")} isDisabled />
                            </FormSelect>
                        </FormGroup>
                        {authentication === "identity" &&
                        <FormGroup label={_("Identity file")} fieldId="connection-identity" isRequired>
                            <TextInput id="connection-identity" isRequired />
                        </FormGroup>}
                    </FormSection>
                    <FormSection title={_("Connection test")} titleElement="h2">
                        <FormGroup isActionGroup>
                            <Button variant="secondary" isDisabled>{_("Test connection")}</Button>
                        </FormGroup>
                    </FormSection>
                    <ActionList>
                        <ActionListItem>
                            <Button variant="primary" isDisabled>{_("Add connection")}</Button>
                        </ActionListItem>
                        <ActionListItem>
                            <Button variant="link" onClick={() => cockpit.location.go("/connections")}>{_("Cancel")}</Button>
                        </ActionListItem>
                    </ActionList>
                </Form>
            </PageSection>
        </>
    );
};
