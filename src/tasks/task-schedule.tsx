// SPDX-License-Identifier: LGPL-2.1-or-later

import React, { useState } from 'react';
import { Checkbox } from '@patternfly/react-core/dist/esm/components/Checkbox/index.js';
import { FormGroup, FormSection } from '@patternfly/react-core/dist/esm/components/Form/index.js';
import { FormSelect, FormSelectOption } from '@patternfly/react-core/dist/esm/components/FormSelect/index.js';
import { NumberInput } from '@patternfly/react-core/dist/esm/components/NumberInput/index.js';
import { TimePicker } from '@patternfly/react-core/dist/esm/components/TimePicker/index.js';
import { Flex } from '@patternfly/react-core/dist/esm/layouts/Flex/index.js';

import cockpit from 'cockpit';
import { FormHelper } from 'cockpit-components-form-helper.jsx';

const _ = cockpit.gettext;

export const TaskSchedule = ({ frequency, setFrequency, disabled }: {
    frequency: string;
    setFrequency: (value: string) => void;
    disabled: boolean;
}) => {
    const [minute, setMinute] = useState<number | "">(0);
    const [day, setDay] = useState<number | "">(1);
    const [weekdays, setWeekdays] = useState(["Mon"]);
    const weekdayLabels = {
        Mon: _("Monday"),
        Tue: _("Tuesday"),
        Wed: _("Wednesday"),
        Thu: _("Thursday"),
        Fri: _("Friday"),
        Sat: _("Saturday"),
        Sun: _("Sunday"),
    };
    const noDays = weekdays.length === 0;
    const [time, setTime] = useState("02:00");
    const hourly = frequency === "hourly";
    const monthly = frequency === "monthly";
    const scheduled = frequency !== "manual";
    const zone = _("Times use the server’s local time zone.");

    const { id, label, value, setValue, min, max } = hourly
        ? { id: "task-minute", label: _("Minute of hour"), value: minute, setValue: setMinute, min: 0, max: 59 }
        : { id: "task-monthday", label: _("Day of month"), value: day, setValue: setDay, min: 1, max: 31 };
    const invalid = value === "" || !Number.isInteger(value) || value < min || value > max;
    const step = (delta: number) => setValue(value === "" ? min : Math.max(min, Math.min(max, Math.trunc(value) + delta)));
    const help = hourly ? zone : day !== "" && day >= 29 && _("Months without this day are skipped.");

    return (
        <FormSection title={_("Schedule")} titleElement="h2">
            <FormGroup label={_("Frequency")} fieldId="task-frequency">
                <FormSelect
                    id="task-frequency" value={frequency} isDisabled={disabled} onChange={(_, next) => setFrequency(next)}
                    aria-describedby={scheduled ? "task-frequency-helper" : undefined}
                >
                    <FormSelectOption value="manual" label={_("Manual")} />
                    <FormSelectOption value="hourly" label={_("Hourly")} />
                    <FormSelectOption value="daily" label={_("Daily")} />
                    <FormSelectOption value="weekly" label={_("Weekly")} />
                    <FormSelectOption value="monthly" label={_("Monthly")} />
                </FormSelect>
                {scheduled &&
                <FormHelper
                    fieldId="task-frequency" variant="warning"
                    helperText={_("Scheduled tasks cannot be saved yet. Select Manual to save this task.")}
                />}
            </FormGroup>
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
                id="task-weekdays" fieldId="task-weekdays" role="group" label={_("Days of the week")} isRequired hasNoPaddingTop
                aria-invalid={noDays} aria-describedby={noDays ? "task-weekdays-helper" : undefined}
            >
                <Flex flexWrap={{ default: "wrap" }} rowGap={{ default: "rowGapSm" }}>
                    {Object.entries(weekdayLabels).map(([code, label]) => (
                        <Checkbox
                            key={code} id={`task-weekday-${code}`} label={label} isDisabled={disabled}
                            isChecked={weekdays.includes(code)}
                            onChange={(_, checked) => setWeekdays(Object.keys(weekdayLabels).filter(
                                day => day === code ? checked : weekdays.includes(day)
                            ))}
                        />
                    ))}
                </Flex>
                <div aria-live="polite">
                    <FormHelper fieldId="task-weekdays" helperTextInvalid={noDays && _("Select at least one day.")} />
                </div>
            </FormGroup>}
            {scheduled && !hourly &&
            <FormGroup fieldId="task-time-input" label={_("Time")} isRequired>
                <TimePicker
                    key={String(disabled)} id="task-time" aria-label={_("Time")} is24Hour stepMinutes={15} includeSeconds={false}
                    time={time} onChange={(_, next) => setTime(next)} isDisabled={disabled}
                    menuAppendTo={() => document.body}
                    invalidFormatErrorMessage={_("Enter a time in 24-hour format, for example 07:05.")}
                    invalidMinMaxErrorMessage={_("Enter a time between 00:00 and 23:59.")}
                    inputProps={{
                        isRequired: true,
                        "aria-describedby": "task-time-helper",
                        ...(!time && { validated: "error" }),
                        onBlur: () => setTime(time.replace(/^(\d{1,2}):(\d)$/, "$1:0$2")),
                    }}
                />
                <FormHelper fieldId="task-time" helperText={zone} helperTextInvalid={!time && _("Enter a time.")} />
            </FormGroup>}
        </FormSection>
    );
};
