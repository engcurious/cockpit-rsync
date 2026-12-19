// SPDX-License-Identifier: LGPL-2.1-or-later

import React, { useState } from 'react';
import { Breadcrumb, BreadcrumbItem } from '@patternfly/react-core/dist/esm/components/Breadcrumb/index.js';
import { Button } from '@patternfly/react-core/dist/esm/components/Button/index.js';
import { Checkbox, type CheckboxProps } from '@patternfly/react-core/dist/esm/components/Checkbox/index.js';
import { Form, FormGroup, FormSection } from '@patternfly/react-core/dist/esm/components/Form/index.js';
import { FormSelect, FormSelectOption } from '@patternfly/react-core/dist/esm/components/FormSelect/index.js';
import { InputGroup, InputGroupItem } from '@patternfly/react-core/dist/esm/components/InputGroup/index.js';
import { PageBreadcrumb, PageSection } from '@patternfly/react-core/dist/esm/components/Page/index.js';
import { Popover } from '@patternfly/react-core/dist/esm/components/Popover/index.js';
import { TextInput } from '@patternfly/react-core/dist/esm/components/TextInput/index.js';
import { Title } from '@patternfly/react-core/dist/esm/components/Title/index.js';
import { Flex } from '@patternfly/react-core/dist/esm/layouts/Flex/index.js';
import { Split, SplitItem } from '@patternfly/react-core/dist/esm/layouts/Split/index.js';
import { Stack } from '@patternfly/react-core/dist/esm/layouts/Stack/index.js';
import { FolderOpenIcon } from '@patternfly/react-icons/dist/esm/icons/folder-open-icon.js';
import { MinusCircleIcon } from '@patternfly/react-icons/dist/esm/icons/minus-circle-icon.js';
import { OutlinedQuestionCircleIcon } from '@patternfly/react-icons/dist/esm/icons/outlined-question-circle-icon.js';

import cockpit from 'cockpit';
import { FileChooser } from 'cockpit/react/FileChooser';
import { useDialogs, WithDialogs } from 'dialogs';

const _ = cockpit.gettext;

const MachineSelect = ({ id }: { id: string }) => (
    <FormGroup label={_("Machine")} fieldId={id}>
        <FormSelect id={id} value="local">
            <FormSelectOption value="local" label={_("Local machine")} />
            <FormSelectOption value="remote" label={_("Remote machine")} isDisabled />
        </FormSelect>
    </FormGroup>
);

const TaskCheckbox = ({ label, help, ...props }: Omit<CheckboxProps, "ref" | "label"> & { label: string; help: string }) => (
    <Flex alignItems={{ default: "alignItemsCenter" }} flexWrap={{ default: "nowrap" }} spaceItems={{ default: "spaceItemsSm" }}>
        <Checkbox {...props} label={label} />
        <Popover maxWidth="min(20rem, 66vw)" aria-label={label} bodyContent={help} closeBtnAriaLabel={_("Close")}>
            <Button
                variant="plain" type="button" hasNoPadding icon={<OutlinedQuestionCircleIcon />}
                aria-label={cockpit.format(_("Help for $0"), label)}
            />
        </Popover>
    </Flex>
);

const withoutTrailingSlashes = (path: string) => path.replace(/\/+$/, "") || "/";

const FolderInput = ({ browseLabel, source, ...inputProps }: {
    id: string;
    'aria-label'?: string;
    browseLabel: string;
    source?: boolean;
    autoFocus?: boolean;
}) => {
    const dialogs = useDialogs();
    const [path, setPath] = useState("");
    const directory = source && path ? withoutTrailingSlashes(path) : path;

    const browse = () => dialogs.show(
        <FileChooser
            title={browseLabel} onlyDirectories path={directory.startsWith("/") ? directory : ""}
            action={async selected => {
                const next = source ? withoutTrailingSlashes(selected) : selected;
                if (next !== directory)
                    setPath(next);
            }}
        />
    );

    return (
        <Flex direction={{ default: "column" }} spaceItems={{ default: "spaceItemsXs" }}>
            <InputGroup>
                <InputGroupItem isFill>
                    <TextInput {...inputProps} isRequired value={path} onChange={(_, value) => setPath(value)} />
                </InputGroupItem>
                <InputGroupItem>
                    <Button variant="control" icon={<FolderOpenIcon />} aria-label={browseLabel} onClick={browse} />
                </InputGroupItem>
            </InputGroup>
            {source &&
            <TaskCheckbox
                id={`${inputProps.id}-contents`}
                label={_("Copy only the contents of this folder")}
                help={_("Copy the files and subdirectories inside this folder directly into the destination, without creating the source folder itself.")}
                isChecked={path.endsWith("/")} isDisabled={!path || directory === "/"}
                onChange={(_, checked) => setPath(checked ? path + "/" : directory)}
            />}
        </Flex>
    );
};

const SourcePaths = () => {
    const [ids, setIds] = useState([0]);

    const remove = (index: number) => {
        const next = ids[index + 1] ?? ids[index - 1];
        document.getElementById(`task-source-${next}`)?.focus();
        setIds(ids.filter(id => id !== ids[index]));
    };

    return (
        <FormGroup label={_("Paths")} fieldId={`task-source-${ids[0]}`} isRequired>
            <Stack hasGutter>
                {ids.map((id, index) => (
                    <Split key={id}>
                        <SplitItem isFilled>
                            <FolderInput
                                id={`task-source-${id}`} source autoFocus={id !== 0}
                                aria-label={cockpit.format(_("Source path $0"), index + 1)}
                                browseLabel={cockpit.format(_("Browse for source folder $0"), index + 1)}
                            />
                        </SplitItem>
                        {ids.length > 1 &&
                        <SplitItem>
                            <Button
                                variant="plain" icon={<MinusCircleIcon />} onClick={() => remove(index)}
                                aria-label={cockpit.format(_("Remove source $0"), index + 1)}
                            />
                        </SplitItem>}
                    </Split>
                ))}
                <div>
                    <Button variant="link" isInline onClick={() => setIds([...ids, ids[ids.length - 1] + 1])}>
                        {_("Add source")}
                    </Button>
                </div>
            </Stack>
        </FormGroup>
    );
};

export const CreateTaskPage = () => (
    <WithDialogs>
        <PageBreadcrumb hasBodyWrapper={false}>
            <Breadcrumb aria-label={_("Breadcrumb")}>
                <BreadcrumbItem to="#/">{_("Tasks")}</BreadcrumbItem>
                <BreadcrumbItem isActive>{_("Create task")}</BreadcrumbItem>
            </Breadcrumb>
        </PageBreadcrumb>
        <PageSection hasBodyWrapper={false}>
            <Title headingLevel="h1">{_("Create task")}</Title>
        </PageSection>
        <PageSection isFilled hasBodyWrapper={false}>
            <Form isHorizontal isWidthLimited onSubmit={event => event.preventDefault()}>
                <FormSection title={_("Task details")} titleElement="h2">
                    <FormGroup label={_("Name")} fieldId="task-name" isRequired>
                        <TextInput id="task-name" isRequired />
                    </FormGroup>
                </FormSection>
                <FormSection title={_("Source")} titleElement="h2">
                    <MachineSelect id="task-source-machine" />
                    <SourcePaths />
                </FormSection>
                <FormSection title={_("Destination")} titleElement="h2">
                    <MachineSelect id="task-destination-machine" />
                    <FormGroup label={_("Path")} fieldId="task-destination" isRequired>
                        <FolderInput id="task-destination" browseLabel={_("Browse for destination folder")} />
                    </FormGroup>
                </FormSection>
                <FormSection title={_("Synchronization options")} titleElement="h2">
                    <FormGroup isStack>
                        <TaskCheckbox
                            id="task-recursive" label={_("Include subdirectories")} defaultChecked
                            help={_("Copy files from this folder and all its subdirectories.")}
                        />
                        <TaskCheckbox
                            id="task-times" label={_("Preserve modification times")} defaultChecked
                            help={_("Keep the original modification date and time of transferred files.")}
                        />
                        <TaskCheckbox
                            id="task-permissions" label={_("Preserve permissions")}
                            help={_("Keep the original file and directory permission settings.")}
                        />
                        <TaskCheckbox
                            id="task-links" label={_("Preserve symbolic links")}
                            help={_("Copy symbolic links as links instead of copying the files they point to.")}
                        />
                        <TaskCheckbox
                            id="task-delete" label={_("Delete extraneous destination files")} isDisabled
                            help={_("Remove files from the destination that are no longer present in the source. This option is currently unavailable.")}
                        />
                    </FormGroup>
                </FormSection>
                <Flex>
                    <Button variant="primary" type="submit" isDisabled>{_("Create")}</Button>
                    <Button variant="secondary" isDisabled>{_("Preview changes")}</Button>
                    <Button variant="link" onClick={() => cockpit.location.go("/")}>{_("Cancel")}</Button>
                </Flex>
            </Form>
        </PageSection>
    </WithDialogs>
);
