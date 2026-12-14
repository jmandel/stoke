import {publicMeeting} from "../../src/calendar/meeting";
import type { Call } from "../../src/calendar/types";

// Single event copies only. Keep notes and feed capabilities out of third-party URLs.
export function eventLinks(call: Call, origin: string) {
  if (call.audience !== "public" || call.minutes <= 0 || call.cancelled)
    return [];
  const start = Date.parse(call.start);
  const end = start + call.minutes * 60000;
  const iso = (ms: number) => new Date(ms).toISOString().replace(".000Z", "Z");
  const compact = (ms: number) => iso(ms).replace(/[-:]|\.\d+/g, "");
  const title = call.title || call.ownerName;
  const page = new URL("/calendar", origin);
  page.searchParams.set("call", call.id);
  const details = call.ownerName + "\n" + page.href;
  const meeting=publicMeeting(call);
  const google = new URLSearchParams({
    action: "TEMPLATE",
    text: title,
    stz: "America/New_York",
    etz: "America/New_York",
    dates: compact(start) + "/" + compact(end),
    details,
    ...(meeting ? {location:meeting} : {}),
  });
  const outlook = new URLSearchParams({
    path: "/calendar/action/compose",
    rru: "addevent",
    subject: title,
    startdt: iso(start),
    enddt: iso(end),
    body: details,
    ...(meeting ? {location:meeting} : {}),
  })
    .toString()
    .replaceAll("+", "%20");
  return [
    {
      name: "Google Calendar",
      href: "https://calendar.google.com/calendar/r/eventedit?" + google.toString().replaceAll("+", "%20"),
    },
    {
      name: "Outlook · work or school",
      href: "https://outlook.office.com/calendar/deeplink/compose?" + outlook,
    },
    {
      name: "Outlook · personal",
      href: "https://outlook.live.com/calendar/deeplink/compose?" + outlook,
    },
  ];
}
