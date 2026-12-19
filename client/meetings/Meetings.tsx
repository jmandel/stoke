// Top-level lazy-loaded entry point for Stoke Meetings (/meetings and /meetings/:eventId/*).
// Splits DirectoryView (/meetings) from EventShell (/meetings/:eventId/*) so the directory
// never downloads agenda/event/markdown code.

import React from "react";
import { useWorkspace } from "../workspace";
import { parseMeetingsRoute } from "./helpers";
import { DirectoryView } from "./DirectoryView";
import { EventShell } from "./EventShell";

export default function Meetings() {
  const path = useWorkspace((s) => s.path);
  const route = parseMeetingsRoute(path);

  if (route.view === "directory") {
    return <DirectoryView />;
  }
  if (route.view === "session") {
    return <EventShell key={route.eventId} eventParam={route.eventId} sessionParam={route.sessionId} />;
  }
  return <EventShell key={route.eventId} eventParam={route.eventId} tab={route.tab} />;
}
