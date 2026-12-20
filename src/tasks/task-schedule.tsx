// SPDX-License-Identifier: LGPL-2.1-or-later
/// <reference lib="es2021.intl" />

import React from 'react';
import { Button } from '@patternfly/react-core/dist/esm/components/Button/index.js';
import { Checkbox } from '@patternfly/react-core/dist/esm/components/Checkbox/index.js';
import { Content } from '@patternfly/react-core/dist/esm/components/Content/index.js';
import { Divider } from '@patternfly/react-core/dist/esm/components/Divider/index.js';
import { FormGroup, FormSection } from '@patternfly/react-core/dist/esm/components/Form/index.js';
import { FormSelect, FormSelectOption } from '@patternfly/react-core/dist/esm/components/FormSelect/index.js';
import { List, ListItem } from '@patternfly/react-core/dist/esm/components/List/index.js';
import { NumberInput } from '@patternfly/react-core/dist/esm/components/NumberInput/index.js';
import { TimePicker } from '@patternfly/react-core/dist/esm/components/TimePicker/index.js';
import { Title } from '@patternfly/react-core/dist/esm/components/Title/index.js';
import { Flex } from '@patternfly/react-core/dist/esm/layouts/Flex/index.js';
import { Split, SplitItem } from '@patternfly/react-core/dist/esm/layouts/Split/index.js';
import { Stack } from '@patternfly/react-core/dist/esm/layouts/Stack/index.js';
import { MinusCircleIcon } from '@patternfly/react-icons/dist/esm/icons/minus-circle-icon.js';
import { PlusIcon } from '@patternfly/react-icons/dist/esm/icons/plus-icon.js';

import cockpit from 'cockpit';
import { FormHelper } from 'cockpit-components-form-helper.jsx';
import { dateFormatLang } from 'timeformat';

const _ = cockpit.gettext;

export interface ScheduleRule {
    id: number;
    frequency: "hourly" | "daily" | "weekly" | "monthly";
    minute: number | "";
    day: number | "";
    weekdays: string[];
    time: string;
}

const weekdayLabels = () => ({
    Mon: _("Monday"),
    Tue: _("Tuesday"),
    Wed: _("Wednesday"),
    Thu: _("Thursday"),
    Fri: _("Friday"),
    Sat: _("Saturday"),
    Sun: _("Sunday"),
});

const inRange = (value: number | "", min: number, max: number): value is number =>
    value !== "" && Number.isInteger(value) && value >= min && value <= max;

function describeSchedule({ frequency, minute, time, weekdays, day }: ScheduleRule) {
    if (frequency === "hourly") {
        if (!inRange(minute, 0, 59))
            return;
        if (minute === 0)
            return _("Every hour, on the hour.");
        return cockpit.format(cockpit.ngettext("Every hour, $0 minute past the hour.", "Every hour, $0 minutes past the hour.", minute), minute);
    }

    if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(time))
        return;
    const at = time.padStart(5, "0");
    if (frequency === "daily")
        return cockpit.format(_("Every day at $0."), at);
    if (frequency === "monthly" && inRange(day, 1, 31))
        return cockpit.format(_("On day $0 of every month at $1."), day, at);
    if (frequency === "weekly" && weekdays.length) {
        const days = Object.entries(weekdayLabels())
                .filter(([code]) => weekdays.includes(code))
                .map(([, label]) => label);
        if (days.length === weekdays.length)
            return cockpit.format(_("Every $0 at $1."), new Intl.ListFormat(dateFormatLang()).format(days), at);
    }
}

const ScheduleFields = ({ rule, update, disabled }: {
    rule: ScheduleRule;
    update: (changes: Partial<ScheduleRule>) => void;
    disabled: boolean;
}) => {
    const { frequency, minute, day, weekdays, time } = rule;
    const prefix = `task-schedule-${rule.id}`;
    const labels = weekdayLabels();
    const noDays = weekdays.length === 0;
    const hourly = frequency === "hourly";
    const monthly = frequency === "monthly";

    const id = prefix + (hourly ? "-minute" : "-monthday");
    const label = hourly ? _("Minute of hour") : _("Day of month");
    const value = hourly ? minute : day;
    const min = hourly ? 0 : 1;
    const max = hourly ? 59 : 31;
    const setValue = (next: number | "") => update(hourly ? { minute: next } : { day: next });
    const invalid = !inRange(value, min, max);
    const step = (delta: number) => setValue(value === "" ? min : Math.max(min, Math.min(max, Math.trunc(value) + delta)));
    const help = monthly && day !== "" && day >= 29 && _("Months without this day are skipped.");

    return (
        <>
            {(hourly || monthly) &&
            <FormGroup fieldId={id} label={label} isRequired>
                <NumberInput
                    value={value} min={min} max={max} isDisabled={disabled} validated={invalid ? "error" : "default"}
                    inputAriaLabel={label} minusBtnAriaLabel={_("Decrease")} plusBtnAriaLabel={_("Increase")}
                    inputProps={{ id, min, max, isRequired: true, "aria-describedby": invalid || help ? id + "-helper" : undefined }}
                    onMinus={() => step(-1)} onPlus={() => step(1)}
                    onChange={event => {
                        // PatternFly converts an empty input to zero on blur.
                        if (event.type === "blur" && value === "")
                            event.currentTarget.value = "";
                        setValue(event.currentTarget.value === "" ? "" : event.currentTarget.valueAsNumber);
                    }}
                />
                <FormHelper
                    fieldId={id} helperText={help}
                    helperTextInvalid={invalid && cockpit.format(_("Enter a whole number from $0 to $1."), min, max)}
                />
            </FormGroup>}
            {frequency === "weekly" &&
            <FormGroup
                id={prefix + "-weekdays"} fieldId={prefix + "-weekdays"} role="group" label={_("Days of the week")} isRequired hasNoPaddingTop
                aria-invalid={noDays} aria-describedby={noDays ? prefix + "-weekdays-helper" : undefined}
            >
                <Flex flexWrap={{ default: "wrap" }} rowGap={{ default: "rowGapSm" }}>
                    {Object.entries(labels).map(([code, label]) => (
                        <Checkbox
                            key={code} id={`${prefix}-weekday-${code}`} label={label} isDisabled={disabled}
                            isChecked={weekdays.includes(code)}
                            onChange={(_, checked) => update({
                                weekdays: Object.keys(labels).filter(d => d === code ? checked : weekdays.includes(d)),
                            })}
                        />
                    ))}
                </Flex>
                <div aria-live="polite">
                    <FormHelper fieldId={prefix + "-weekdays"} helperTextInvalid={noDays && _("Select at least one day.")} />
                </div>
            </FormGroup>}
            {!hourly &&
            <FormGroup fieldId={prefix + "-time-input"} label={_("Time")} isRequired>
                <TimePicker
                    key={String(disabled)} id={prefix + "-time"} aria-label={_("Time")} is24Hour stepMinutes={15} includeSeconds={false}
                    time={time} onChange={(_, next) => update({ time: next })} isDisabled={disabled}
                    menuAppendTo={() => document.body}
                    invalidFormatErrorMessage={_("Enter a time in 24-hour format, for example 07:05.")}
                    invalidMinMaxErrorMessage={_("Enter a time between 00:00 and 23:59.")}
                    inputProps={{
                        isRequired: true,
                        "aria-describedby": time ? "task-zone-helper" : prefix + "-time-helper",
                        ...(!time && { validated: "error" }),
                        onBlur: () => update({ time: time.replace(/^(\d{1,2}):(\d)$/, "$1:0$2") }),
                    }}
                />
                <FormHelper fieldId={prefix + "-time"} helperTextInvalid={!time && _("Enter a time.")} />
            </FormGroup>}
        </>
    );
};

export const TaskSchedule = ({ rules, setRules, disabled }: {
    rules: ScheduleRule[];
    setRules: React.Dispatch<React.SetStateAction<ScheduleRule[]>>;
    disabled: boolean;
}) => {
    const manual = rules.length === 0;
    const multiple = rules.length > 1;
    const add = () => {
        const id = manual ? 0 : rules[rules.length - 1].id + 1;
        setRules([...rules, { id, frequency: "daily", minute: 0, day: 1, weekdays: ["Mon"], time: "02:00" }]);
    };

    const remove = (index: number) => {
        const next = rules[index + 1] ?? rules[index - 1];
        document.getElementById(next ? `task-schedule-${next.id}-frequency` : "task-add-schedule")?.focus();
        setRules(rules.filter((_, i) => i !== index));
    };

    return (
        <FormSection title={!manual && _("Schedule")} titleElement="h2" {...(manual && { "aria-labelledby": "task-manual-title" })}>
            {rules.map((rule, index) => {
                const prefix = `task-schedule-${rule.id}`;
                const update = (changes: Partial<ScheduleRule>) =>
                    setRules(current => current.map(item => item.id === rule.id ? { ...item, ...changes } : item));

                return (
                    <Stack
                        key={rule.id} hasGutter role="group"
                        aria-labelledby={multiple ? prefix + "-title" : undefined}
                    >
                        {index > 0 && <Divider />}
                        {multiple &&
                        <Title headingLevel="h3" size="md" id={prefix + "-title"}>
                            {cockpit.format(_("Schedule $0"), index + 1)}
                        </Title>}
                        <FormGroup label={_("Frequency")} fieldId={prefix + "-frequency"}>
                            <Split>
                                <SplitItem isFilled>
                                    <FormSelect
                                        id={prefix + "-frequency"} value={rule.frequency} isDisabled={disabled} autoFocus
                                        onChange={(_, value) => update({ frequency: value as ScheduleRule["frequency"] })}
                                    >
                                        <FormSelectOption value="hourly" label={_("Hourly")} />
                                        <FormSelectOption value="daily" label={_("Daily")} />
                                        <FormSelectOption value="weekly" label={_("Weekly")} />
                                        <FormSelectOption value="monthly" label={_("Monthly")} />
                                    </FormSelect>
                                </SplitItem>
                                <SplitItem>
                                    <Button
                                        variant="plain" icon={<MinusCircleIcon />} isDisabled={disabled}
                                        aria-label={cockpit.format(_("Remove schedule $0"), index + 1)}
                                        onClick={() => remove(index)}
                                    />
                                </SplitItem>
                            </Split>
                        </FormGroup>
                        <ScheduleFields rule={rule} update={update} disabled={disabled} />
                    </Stack>
                );
            })}
            <div className="pf-v6-c-form__group">
                {manual && <h2 id="task-manual-title" className="pf-v6-c-form__section-title">{_("Schedule")}</h2>}
                <div className="pf-v6-c-form__group-control pf-m-stack">
                    {manual && <FormHelper fieldId="task-manual" helperText={_("This task will only run when started manually.")} />}
                    <div>
                        <Button
                            id="task-add-schedule" variant="link" isInline icon={<PlusIcon />} isDisabled={disabled} onClick={add}
                            aria-describedby={manual ? "task-manual-helper" : undefined}
                        >
                            {manual ? _("Add schedule") : _("Add another schedule")}
                        </Button>
                    </div>
                </div>
            </div>
            {!manual &&
            <FormGroup>
                <Flex
                    component="section" id="task-schedule-summary" aria-labelledby="task-summary-title"
                    direction={{ default: "column" }} spaceItems={{ default: "spaceItemsXs" }}
                >
                    <Title headingLevel="h3" size="md" id="task-summary-title">{_("Schedule summary")}</Title>
                    <Content component="p">{_("This task would synchronize files at the following times.")}</Content>
                    <List aria-live="polite">
                        {rules.map((rule, index) => (
                            <ListItem key={rule.id}>
                                {describeSchedule(rule) ?? cockpit.format(_("Schedule $0 is incomplete."), index + 1)}
                            </ListItem>
                        ))}
                    </List>
                    <FormHelper fieldId="task-zone" helperText={_("Times use the server’s local time zone.")} />
                </Flex>
                <FormHelper
                    fieldId="task-schedule-warning" variant="warning"
                    helperText={_("Scheduled tasks cannot be saved yet. Remove all schedules to save this task.")}
                />
            </FormGroup>}
        </FormSection>
    );
};
