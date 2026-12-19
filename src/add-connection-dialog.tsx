// SPDX-License-Identifier: LGPL-2.1-or-later

import React, { useState } from 'react';
import { Button } from '@patternfly/react-core/dist/esm/components/Button/index.js';
import { Form, FormGroup, FormHelperText } from '@patternfly/react-core/dist/esm/components/Form/index.js';
import { FormSelect, FormSelectOption } from '@patternfly/react-core/dist/esm/components/FormSelect/index.js';
import { HelperText, HelperTextItem } from '@patternfly/react-core/dist/esm/components/HelperText/index.js';
import { Modal, ModalBody, ModalFooter, ModalHeader } from '@patternfly/react-core/dist/esm/components/Modal/index.js';
import { ModalBoxCloseButton } from '@patternfly/react-core/dist/esm/components/Modal/ModalBoxCloseButton.js';
import { TextInput } from '@patternfly/react-core/dist/esm/components/TextInput/index.js';

import cockpit from 'cockpit';
import { useDialogs } from 'dialogs.jsx';

const _ = cockpit.gettext;

export const AddConnectionDialog = () => {
    const Dialogs = useDialogs();
    const handleClose = Dialogs.close;
    const [authentication, setAuthentication] = useState("config");

    const onEscape = ({ target }: KeyboardEvent) => {
        // Close the native popup synchronously so a second Escape reaches the modal.
        if (target instanceof HTMLSelectElement && CSS.supports("selector(:open)") && target.matches(":open")) {
            target.blur();
            target.focus();
        } else {
            Dialogs.close();
        }
    };

    return (
        <Modal
            isOpen
            position="top"
            variant="medium"
            aria-labelledby="add-connection-title"
            elementToFocus="#connection-name"
            onEscapePress={onEscape}
        >
            {/* PatternFly 6.7's automatic close button does not expose its accessible label. */}
            <ModalBoxCloseButton aria-label={_("Close")} onClose={handleClose} />
            <ModalHeader title={_("Add connection")} labelId="add-connection-title" />
            <ModalBody>
                <Form isHorizontal onSubmit={event => event.preventDefault()}>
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
                    <FormGroup label={_("Authentication")} fieldId="connection-authentication">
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
                    <FormGroup isActionGroup>
                        <Button variant="secondary" isDisabled>{_("Test connection")}</Button>
                    </FormGroup>
                </Form>
            </ModalBody>
            <ModalFooter>
                <Button variant="primary" isDisabled>{_("Add")}</Button>
                <Button variant="link" onClick={handleClose}>{_("Cancel")}</Button>
            </ModalFooter>
        </Modal>
    );
};
