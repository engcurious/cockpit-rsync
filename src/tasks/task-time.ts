// SPDX-License-Identifier: LGPL-2.1-or-later

import { useEffect, useState } from "react";
import cockpit from "cockpit";
import { formatter } from "timeformat";

const _ = cockpit.gettext;
const timedate = "org.freedesktop.timedate1";

const timestamps = (timeZone: string) => formatter({
    year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone, timeZoneName: "short",
});

export async function readServerTime() {
    let bus: cockpit.DBusClient | undefined;
    try {
        bus = cockpit.dbus(timedate, { bus: "system" });
        const [result] = await bus.call("/org/freedesktop/timedate1", "org.freedesktop.DBus.Properties", "Get", [timedate, "Timezone"]);
        const zone = (result as cockpit.Variant).v;
        if (typeof zone === "string" && zone)
            return { zone, timestamp: timestamps(zone) };
    } catch {
        // timedate1 may be unavailable, or Intl may not recognize the server's zone.
    } finally {
        bus?.close();
    }
    return { zone: null, timestamp: timestamps("UTC") };
}

let serverTime: ReturnType<typeof readServerTime> | undefined;

export function useServerTime() {
    const [time, setTime] = useState<Awaited<ReturnType<typeof readServerTime>>>();
    useEffect(() => {
        serverTime ??= readServerTime();
        serverTime.then(setTime);
    }, []);
    return time;
}

export function scheduleZone(zone: string | null | undefined) {
    if (zone === null)
        return _("The server’s time zone is unavailable. Schedules still use the server’s local time.");
    return zone ? cockpit.format(_("All times use the server’s time zone ($0)."), zone) : _("Times use the server’s local time zone.");
}
