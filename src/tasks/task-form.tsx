// SPDX-License-Identifier: LGPL-2.1-or-later

import React, { useEffect, useRef, useState } from 'react';
import { Alert } from '@patternfly/react-core/dist/esm/components/Alert/index.js';
import { Breadcrumb, BreadcrumbItem } from '@patternfly/react-core/dist/esm/components/Breadcrumb/index.js';
import { Button } from '@patternfly/react-core/dist/esm/components/Button/index.js';
import { Checkbox, type CheckboxProps } from '@patternfly/react-core/dist/esm/components/Checkbox/index.js';
import { Form, FormGroup, FormSection } from '@patternfly/react-core/dist/esm/components/Form/index.js';
import { FormSelect, FormSelectOption } from '@patternfly/react-core/dist/esm/components/FormSelect/index.js';
import { InputGroup, InputGroupItem } from '@patternfly/react-core/dist/esm/components/InputGroup/index.js';
import { PageBreadcrumb, PageSection } from '@patternfly/react-core/dist/esm/components/Page/index.js';
import { Popover } from '@patternfly/react-core/dist/esm/components/Popover/index.js';
import { Spinner } from '@patternfly/react-core/dist/esm/components/Spinner/index.js';
import { TextInput } from '@patternfly/react-core/dist/esm/components/TextInput/index.js';
import { Title } from '@patternfly/react-core/dist/esm/components/Title/index.js';
import { Flex } from '@patternfly/react-core/dist/esm/layouts/Flex/index.js';
import { Split, SplitItem } from '@patternfly/react-core/dist/esm/layouts/Split/index.js';
import { Stack } from '@patternfly/react-core/dist/esm/layouts/Stack/index.js';
import { FolderOpenIcon } from '@patternfly/react-icons/dist/esm/icons/folder-open-icon.js';
import { MinusCircleIcon } from '@patternfly/react-icons/dist/esm/icons/minus-circle-icon.js';
import { OutlinedQuestionCircleIcon } from '@patternfly/react-icons/dist/esm/icons/outlined-question-circle-icon.js';

import cockpit from 'cockpit';
import { FormHelper } from 'cockpit-components-form-helper.jsx';
import { FileChooser } from 'cockpit/react/FileChooser';
import { useDialogs, WithDialogs } from 'dialogs';
import { SHOW_CONNECTIONS } from '../features.js';
import { Preview } from '../rsync/preview.js';
import { canRun, monitorTasks, systemd, type Status } from './task-execution.js';
import { scheduleRule, TaskSchedule } from './task-schedule.jsx';
import { type OriginalTask, type PartialSave, saveTaskForm } from './task-save.js';
import { scheduleIssue } from './timers.js';
import { loadTaskForEdit, type SaveTaskResult } from './task-storage.js';
import { isValidTaskName, isValidTaskPath } from './tasks.js';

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

const FolderInput = ({ browseLabel, source, path, setPath, ...inputProps }: {
    path: string;
    setPath: (value: string) => void;
    id: string;
    'aria-label'?: string;
    browseLabel: string;
    source?: boolean;
    autoFocus?: boolean;
}) => {
    const dialogs = useDialogs();
    const directory = source && path ? withoutTrailingSlashes(path) : path;
    const [touched, setTouched] = useState(false);
    const error = (touched || path) && !isValidTaskPath(path) && _("Enter absolute local paths.");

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
                    <TextInput
                        {...inputProps} isRequired value={path} onChange={(_, value) => setPath(value)}
                        onBlur={() => setTouched(true)} validated={error ? "error" : "default"}
                        aria-describedby={error ? `${inputProps.id}-helper` : undefined}
                    />
                </InputGroupItem>
                <InputGroupItem>
                    <Button variant="control" icon={<FolderOpenIcon />} aria-label={browseLabel} onClick={browse} />
                </InputGroupItem>
            </InputGroup>
            <FormHelper fieldId={inputProps.id} helperTextInvalid={error} />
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

type Source = { id: number; path: string };

const SourcePaths = ({ sources, setSources }: { sources: Source[]; setSources: (sources: Source[]) => void }) => {
    const remove = (index: number) => {
        const next = sources[index + 1] ?? sources[index - 1];
        document.getElementById(`task-source-${next.id}`)?.focus();
        setSources(sources.filter((_, i) => i !== index));
    };

    return (
        <FormGroup label={_("Paths")} fieldId={`task-source-${sources[0].id}`} isRequired>
            <Stack hasGutter>
                {sources.map(({ id, path }, index) => (
                    <Split key={id}>
                        <SplitItem isFilled>
                            <FolderInput
                                id={`task-source-${id}`} source autoFocus={id !== 0 && !path}
                                path={path} setPath={value => setSources(sources.map(s => s.id === id ? { id, path: value } : s))}
                                aria-label={cockpit.format(_("Source path $0"), index + 1)}
                                browseLabel={cockpit.format(_("Browse for source folder $0"), index + 1)}
                            />
                        </SplitItem>
                        {sources.length > 1 &&
                        <SplitItem>
                            <Button
                                variant="plain" icon={<MinusCircleIcon />} onClick={() => remove(index)}
                                aria-label={cockpit.format(_("Remove source $0"), index + 1)}
                            />
                        </SplitItem>}
                    </Split>
                ))}
                <div>
                    <Button variant="link" isInline onClick={() => setSources([...sources, { id: sources[sources.length - 1].id + 1, path: "" }])}>
                        {_("Add source")}
                    </Button>
                </div>
            </Stack>
        </FormGroup>
    );
};

type TaskFormProps = { onSaved: (result: SaveTaskResult) => void };

function editError(error: unknown) {
    const problem = error && typeof error === "object" && "problem" in error ? error.problem : null;
    if (problem === "not-found")
        return _("This task no longer exists.");
    if (problem === "change-conflict")
        return _("This task has changed since you opened it. Reload the page before saving.");
    if (problem === "unsupported-task")
        return _("This task could not be verified and cannot be edited.");
    if (problem === "task-busy")
        return _("A running or stopping task cannot be edited.");
}

export const TaskFormPage = ({ id, onSaved }: TaskFormProps & { id: string | null }) => {
    const [original, setOriginal] = useState<OriginalTask | string>();
    const [status, setStatus] = useState<Status>("unknown");

    useEffect(() => {
        if (id === null)
            return;
        let active = true;
        const monitor = monitorTasks(cockpit.dbus(systemd, { bus: "session" }), (_, value) => setStatus(value));
        monitor.ready.then(() => active ? loadTaskForEdit(id, monitor.verified) : undefined).then(
            task => { if (active) setOriginal(task); },
            error => { if (active) setOriginal(editError(error) ?? _("This task could not be loaded.")); }
        );
        return () => {
            active = false;
            monitor.close();
        };
    }, [id]);

    if (typeof original === "string")
        return (
            <PageSection>
                <Stack hasGutter>
                    <Alert isInline variant="danger" title={original} />
                    <Button variant="link" onClick={() => cockpit.location.go("/")}>{_("Tasks")}</Button>
                </Stack>
            </PageSection>
        );
    if (id !== null && !original)
        return <PageSection><Spinner aria-label={_("Loading task")} /></PageSection>;

    return (
        <WithDialogs>
            <TaskForm original={original} locked={id !== null && !canRun(status)} onSaved={onSaved} />
        </WithDialogs>
    );
};

const TaskForm = ({ original, locked, onSaved }: TaskFormProps & { original: OriginalTask | undefined; locked: boolean }) => {
    const dialogs = useDialogs();
    const task = original?.task;
    const title = task ? _("Edit task") : _("Create task");
    const [name, setName] = useState(task?.name ?? "");
    const [nameTouched, setNameTouched] = useState(false);
    const [saving, setSaving] = useState(false);
    const [partial, setPartial] = useState<PartialSave>();
    const [error, setError] = useState("");
    const submitting = useRef(false);
    const [sources, setSources] = useState(() => (task?.sources ?? [""]).map((path, id) => ({ id, path })));
    const [destination, setDestination] = useState(task?.destination ?? "");
    const [recursive, setRecursive] = useState(task?.recursive ?? true);
    const [times, setTimes] = useState(task?.times ?? true);
    const [perms, setPerms] = useState(task?.perms ?? false);
    const [links, setLinks] = useState(task?.links ?? false);
    const [schedules, setSchedules] = useState(() => original?.timer?.rules.map((rule, id) => scheduleRule(id, rule)) ?? []);
    const paths = sources.map(s => s.path);
    const request = { sources: paths, destination, recursive, times, perms, links };
    const ready = recursive && [...paths, destination].every(isValidTaskPath);
    const validName = isValidTaskName(name);
    const issue = scheduleIssue(schedules);
    const disabled = saving || locked || !!partial;
    const retry = partial?.retry;
    const startsTimer = retry && ("recovery" in retry ? retry.recovery.target === "active" : !retry.timer);
    const valid = ready && validName && !locked && !issue && (!partial || !!retry);
    const nameError = (nameTouched || name) && !validName &&
        (name.trim() ? _("Avoid control characters, leading or trailing spaces, and a final backslash.") : _("Enter a name."));

    const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (submitting.current || !valid || dialogs.isActive() || !event.currentTarget.checkValidity())
            return;

        const location = cockpit.location;
        submitting.current = true;
        setSaving(true);
        setError("");
        try {
            const result = await saveTaskForm({ name, ...request }, schedules, retry ?? original);
            if (location !== cockpit.location)
                return;
            if ("title" in result) {
                setPartial(result);
                submitting.current = false;
                setSaving(false);
            } else {
                onSaved(result);
            }
        } catch (ex) {
            submitting.current = false;
            setSaving(false);
            const message = ex && typeof ex === "object" && "message" in ex ? String(ex.message) : cockpit.message(String(ex));
            setError(editError(ex) ?? message);
        }
    };

    const form = (
        <fieldset disabled={disabled} className="pf-v6-c-form__fieldset">
            <Form id="task-form" isHorizontal isWidthLimited onSubmit={handleSubmit}>
                <FormSection title={_("Task details")} titleElement="h2">
                    <FormGroup label={_("Name")} fieldId="task-name" isRequired>
                        <TextInput
                            id="task-name" isRequired value={name} onChange={(_, value) => setName(value)}
                            onBlur={() => setNameTouched(true)} validated={nameError ? "error" : "default"}
                            aria-describedby={nameError ? "task-name-helper" : undefined}
                        />
                        <FormHelper fieldId="task-name" helperTextInvalid={nameError} />
                    </FormGroup>
                </FormSection>
                <FormSection title={_("Source")} titleElement="h2">
                    {SHOW_CONNECTIONS && <MachineSelect id="task-source-machine" />}
                    <SourcePaths sources={sources} setSources={setSources} />
                </FormSection>
                <FormSection title={_("Destination")} titleElement="h2">
                    {SHOW_CONNECTIONS && <MachineSelect id="task-destination-machine" />}
                    <FormGroup label={_("Path")} fieldId="task-destination" isRequired>
                        <FolderInput id="task-destination" path={destination} setPath={setDestination} browseLabel={_("Browse for destination folder")} />
                    </FormGroup>
                </FormSection>
                <FormSection title={_("Synchronization options")} titleElement="h2">
                    <FormGroup isStack>
                        <TaskCheckbox
                            id="task-recursive" label={_("Include subdirectories")} isChecked={recursive}
                            onChange={(_, checked) => setRecursive(checked)}
                            description={!recursive && _("Creating or previewing a task requires Include subdirectories.")}
                            help={_("Copy files from this folder and all its subdirectories.")}
                        />
                        <TaskCheckbox
                            id="task-times" label={_("Preserve modification times")} isChecked={times}
                            onChange={(_, checked) => setTimes(checked)}
                            help={_("Keep the original modification date and time of transferred files.")}
                        />
                        <TaskCheckbox
                            id="task-permissions" label={_("Preserve permissions")}
                            isChecked={perms} onChange={(_, checked) => setPerms(checked)}
                            help={_("Keep the original file and directory permission settings.")}
                        />
                        <TaskCheckbox
                            id="task-links" label={_("Preserve symbolic links")}
                            isChecked={links} onChange={(_, checked) => setLinks(checked)}
                            help={_("Copy symbolic links as links instead of copying the files they point to.")}
                        />
                        <TaskCheckbox
                            id="task-delete" label={_("Delete extraneous destination files")} isDisabled
                            help={_("Remove files from the destination that are no longer present in the source. This option is currently unavailable.")}
                        />
                    </FormGroup>
                </FormSection>
                <TaskSchedule rules={schedules} setRules={setSchedules} disabled={disabled} duplicate={issue === "duplicate"} />
                {error && <Alert isInline isLiveRegion variant="danger" title={_("Could not save the task.")}>{error}</Alert>}
                {!partial &&
                <Flex>
                    <Button
                        variant="primary" type="submit" isDisabled={!valid || saving}
                        isLoading={saving} spinnerAriaLabel={_("Saving task")}
                    >
                        {original ? _("Save changes") : _("Create")}
                    </Button>
                    <Button
                        variant="secondary" isDisabled={!ready}
                        onClick={() => {
                            if (!dialogs.isActive())
                                dialogs.show(<Preview request={request} />);
                        }}
                    >
                        {_("Preview changes")}
                    </Button>
                    <Button variant="link" onClick={() => cockpit.location.go("/")}>{_("Cancel")}</Button>
                </Flex>}
            </Form>
        </fieldset>
    );

    return (
        <>
            {locked && <Alert isInline isLiveRegion variant="warning" title={_("Editing is disabled until the task is inactive.")} />}
            <PageBreadcrumb hasBodyWrapper={false}>
                <Breadcrumb aria-label={_("Breadcrumb")}>
                    <BreadcrumbItem to={saving ? "" : "#/"}>{_("Tasks")}</BreadcrumbItem>
                    <BreadcrumbItem isActive>{title}</BreadcrumbItem>
                </Breadcrumb>
            </PageBreadcrumb>
            <PageSection hasBodyWrapper={false}>
                <Title headingLevel="h1">{title}</Title>
            </PageSection>
            <PageSection isFilled hasBodyWrapper={false}>
                {form}
                {partial &&
                <Alert isInline isLiveRegion variant="warning" title={partial.title}>
                    <p>{partial.detail}</p>
                    <p>{cockpit.format(_("Task ID: $0"), partial.id)}</p>
                    <Flex>
                        {retry &&
                        <Button
                            variant="secondary" type="submit" form="task-form" isDisabled={!valid || saving}
                            isLoading={saving} spinnerAriaLabel={_("Saving task")}
                        >
                            {startsTimer ? _("Retry and start timer") : _("Retry scheduling")}
                        </Button>}
                        <Button variant="link" isDisabled={saving} onClick={() => cockpit.location.go("/")}>{_("Tasks")}</Button>
                    </Flex>
                </Alert>}
            </PageSection>
        </>
    );
};
