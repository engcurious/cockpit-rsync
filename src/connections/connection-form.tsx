// SPDX-License-Identifier: LGPL-2.1-or-later

import React, { useRef, useState } from 'react';
import { ActionList, ActionListItem } from '@patternfly/react-core/dist/esm/components/ActionList/index.js';
import { Alert } from '@patternfly/react-core/dist/esm/components/Alert/index.js';
import { Breadcrumb, BreadcrumbItem } from '@patternfly/react-core/dist/esm/components/Breadcrumb/index.js';
import { Button } from '@patternfly/react-core/dist/esm/components/Button/index.js';
import { Form, FormGroup, FormSection } from '@patternfly/react-core/dist/esm/components/Form/index.js';
import { FormSelect, FormSelectOption } from '@patternfly/react-core/dist/esm/components/FormSelect/index.js';
import { PageBreadcrumb, PageSection } from '@patternfly/react-core/dist/esm/components/Page/index.js';
import { TextInput } from '@patternfly/react-core/dist/esm/components/TextInput/index.js';
import { Title } from '@patternfly/react-core/dist/esm/components/Title/index.js';

import cockpit from 'cockpit';
import { FormHelper } from 'cockpit-components-form-helper.jsx';

import { createConnection, updateConnection, type Connection, type NewConnection, type SaveConnectionResult } from './connections.js';

const _ = cockpit.gettext;

export const ConnectionFormPage = ({ connection, onSaved }: {
    connection?: Connection;
    onSaved: (result: SaveConnectionResult) => void;
}) => {
    const title = connection ? _("Edit connection") : _("Add connection");
    const [name, setName] = useState(connection?.name ?? "");
    const [host, setHost] = useState(connection?.host ?? "");
    const [port, setPort] = useState(connection?.port?.toString() ?? "");
    const [invalidPort, setInvalidPort] = useState(false);
    const [user, setUser] = useState(connection?.user ?? "");
    const [authentication, setAuthentication] = useState<string>(connection?.authentication ?? "config");
    const [identityFile, setIdentityFile] = useState(connection?.identityFile ?? "");
    const [touched, setTouched] = useState({ name: false, host: false, identity: false });
    const [error, setError] = useState("");
    const [saving, setSaving] = useState(false);
    const submitting = useRef(false);

    const nameError = touched.name && !name.trim() && _("Enter a name.");
    const hostError = touched.host && !host.trim() && _("Enter a host.");
    const invalidIdentity = authentication === "identity" && !identityFile.startsWith("/");
    const identityError = (touched.identity || identityFile) && invalidIdentity && _("Enter an absolute path to the identity file.");
    const data: NewConnection = {
        name: name.trim(),
        type: "ssh",
        host: host.trim(),
        ...(port && { port: Number(port) }),
        ...(user.trim() && { user: user.trim() }),
        ...(authentication === "identity" ? { authentication: "identity", identityFile } : { authentication: "config" })
    };
    const changed = !connection || data.name !== connection.name.trim() || data.host !== connection.host ||
        data.port !== connection.port || data.user !== connection.user ||
        data.authentication !== connection.authentication || data.identityFile !== connection.identityFile;
    const valid = changed && data.name && data.host && !invalidPort && !invalidIdentity;

    const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (submitting.current || !valid || !event.currentTarget.checkValidity())
            return;

        const location = cockpit.location;
        submitting.current = true;
        setSaving(true);
        setError("");
        try {
            const result = connection ? await updateConnection(connection, data) : await createConnection(data);
            if (location === cockpit.location)
                onSaved(result);
        } catch (ex) {
            submitting.current = false;
            setSaving(false);
            const message = ex && typeof ex === "object" && "message" in ex ? ex.message : null;
            if (message === "connection-conflict")
                setError(_("This connection has changed since you opened it. Reload the page to review the latest version."));
            else if (message === "connection-not-found")
                setError(_("This connection no longer exists."));
            else if (message === "invalid-profile")
                setError(_("Check the host, user and authentication settings. Enter the user and port separately from the host."));
            else if (message === "storage-access-denied")
                setError(_("Could not save the connection. Check access to your configuration directory."));
            else
                setError(_("Could not confirm that the connection was saved. Check the connections list before trying again."));
        }
    };

    return (
        <>
            <PageBreadcrumb hasBodyWrapper={false}>
                <Breadcrumb aria-label={_("Breadcrumb")}>
                    <BreadcrumbItem to="#/connections">{_("Connections")}</BreadcrumbItem>
                    <BreadcrumbItem isActive>{title}</BreadcrumbItem>
                </Breadcrumb>
            </PageBreadcrumb>
            <PageSection hasBodyWrapper={false}>
                <Title headingLevel="h1">{title}</Title>
            </PageSection>
            <PageSection isFilled hasBodyWrapper={false}>
                <Form isHorizontal isWidthLimited onSubmit={handleSubmit}>
                    <FormSection title={_("Connection details")} titleElement="h2">
                        <FormGroup label={_("Name")} fieldId="connection-name" isRequired>
                            <TextInput
                                id="connection-name" isRequired isDisabled={saving} value={name}
                                onChange={(_, value) => setName(value)}
                                onBlur={() => setTouched({ ...touched, name: true })}
                                validated={nameError ? "error" : "default"}
                                aria-describedby={nameError ? "connection-name-helper" : undefined}
                            />
                            <FormHelper fieldId="connection-name" helperTextInvalid={nameError} />
                        </FormGroup>
                        <FormGroup label={_("Type")} fieldId="connection-type" isRequired>
                            <FormSelect id="connection-type" value="ssh" isRequired isDisabled={saving}>
                                <FormSelectOption value="ssh" label={_("SSH")} />
                                <FormSelectOption value="rsync" label={_("Rsync daemon")} isDisabled />
                            </FormSelect>
                        </FormGroup>
                        <FormGroup label={_("Host")} fieldId="connection-host" isRequired>
                            <TextInput
                                id="connection-host" isRequired isDisabled={saving} value={host}
                                onChange={(_, value) => setHost(value)}
                                onBlur={() => setTouched({ ...touched, host: true })}
                                validated={hostError ? "error" : "default"} aria-describedby="connection-host-helper"
                            />
                            <FormHelper
                                fieldId="connection-host" helperTextInvalid={hostError}
                                helperText={_("Enter a hostname, IP address or SSH alias.")}
                            />
                        </FormGroup>
                        <FormGroup label={_("Port")} fieldId="connection-port">
                            <TextInput
                                id="connection-port" type="number" min={1} max={65535} step={1} placeholder={_("Default")}
                                value={port} isDisabled={saving} onChange={(_, value) => setPort(value)}
                                onInput={event => setInvalidPort(!event.currentTarget.validity.valid)}
                                validated={invalidPort ? "error" : "default"}
                                aria-describedby={invalidPort ? "connection-port-helper" : undefined}
                            />
                            <FormHelper fieldId="connection-port" helperTextInvalid={invalidPort && _("Enter a whole number from 1 to 65535.")} />
                        </FormGroup>
                        <FormGroup label={_("User")} fieldId="connection-user">
                            <TextInput
                                id="connection-user" placeholder={_("Use SSH configuration")}
                                value={user} isDisabled={saving} onChange={(_, value) => setUser(value)}
                            />
                        </FormGroup>
                    </FormSection>
                    <FormSection title={_("Authentication")} titleElement="h2">
                        <FormGroup label={_("Method")} fieldId="connection-authentication">
                            <FormSelect
                                id="connection-authentication"
                                value={authentication}
                                isDisabled={saving}
                                onChange={(_, value) => {
                                    setAuthentication(value);
                                    setIdentityFile("");
                                    setTouched({ ...touched, identity: false });
                                }}
                            >
                                <FormSelectOption value="config" label={_("SSH configuration")} />
                                <FormSelectOption value="identity" label={_("SSH identity file")} />
                                <FormSelectOption value="password" label={_("Password")} isDisabled />
                            </FormSelect>
                        </FormGroup>
                        {authentication === "identity" &&
                        <FormGroup label={_("Identity file")} fieldId="connection-identity" isRequired>
                            <TextInput
                                id="connection-identity" isRequired isDisabled={saving} value={identityFile}
                                onChange={(_, value) => setIdentityFile(value)}
                                onBlur={() => setTouched({ ...touched, identity: true })}
                                validated={identityError ? "error" : "default"}
                                aria-describedby={identityError ? "connection-identity-helper" : undefined}
                            />
                            <FormHelper fieldId="connection-identity" helperTextInvalid={identityError} />
                        </FormGroup>}
                    </FormSection>
                    <FormSection title={_("Connection test")} titleElement="h2">
                        <FormGroup isActionGroup>
                            <Button variant="secondary" isDisabled>{_("Test connection")}</Button>
                        </FormGroup>
                    </FormSection>
                    {error && <Alert isInline variant="danger" title={error} />}
                    <ActionList>
                        <ActionListItem>
                            <Button
                                variant="primary" type="submit" isDisabled={!valid || saving}
                                isLoading={saving} spinnerAriaLabel={_("Saving connection")}
                            >
                                {connection ? _("Save") : _("Add connection")}
                            </Button>
                        </ActionListItem>
                        <ActionListItem>
                            <Button variant="link" isDisabled={saving} onClick={() => cockpit.location.go("/connections")}>{_("Cancel")}</Button>
                        </ActionListItem>
                    </ActionList>
                </Form>
            </PageSection>
        </>
    );
};
