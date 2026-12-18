// Top-level lazy-loaded entry point for Stoke Meetings (/meetings and /meetings/:eventId/*).
// Splits DirectoryView (/meetings) from EventShell (/meetings/:eventId/*) so the directory
// never downloads agenda/event/markdown code.

import React, { lazy, Suspense } from "react";
import { useWorkspace } from "../workspace";
import { PageLoading } from "../PageLoading";
import { parseMeetingsRoute } from "./helpers";

const DirectoryView = lazy(() => import("./DirectoryView").then((m) => ({ default: m.DirectoryView })));
const EventShell = lazy(() => import("./EventShell").then((m) => ({ default: m.EventShell })));

export default function Meetings() {
  const path = useWorkspace((s) => s.path);
  const route = parseMeetingsRoute(path);

  if (route.view === "directory") {
    return (
      <Suspense fallback={<PageLoading />}>
        <DirectoryView />
      </Suspense>
    );
  }
  if (route.view === "session") {
    return (
      <Suspense fallback={<PageLoading />}>
        <EventShell key={route.eventId} eventParam={route.eventId} sessionParam={route.sessionId} />
      </Suspense>
    );
  }
  return (
    <Suspense fallback={<PageLoading />}>
      <EventShell key={route.eventId} eventParam={route.eventId} tab={route.tab} />
    </Suspense>
  );
}
