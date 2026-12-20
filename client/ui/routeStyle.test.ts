import { describe, expect, test } from "bun:test";
import { routeStyleKey } from "./routeStyle";
import { routeStyleKey as serverRouteStyleKey } from "../../src/appBundle";

describe("routeStyleKey", () => {
  test("server and client share the exact same routeStyleKey function", () => {
    expect(serverRouteStyleKey).toBe(routeStyleKey);
  });

  test("maps global and space-scoped forms routes to forms CSS", () => {
    expect(routeStyleKey("/forms")).toBe("forms");
    expect(routeStyleKey("/forms/")).toBe("forms");
    expect(routeStyleKey("/responses/abc")).toBe("forms");
    expect(routeStyleKey("/s/FHIRI/forms")).toBe("forms");
    expect(routeStyleKey("/s/FHIRI/forms/")).toBe("forms");
    expect(routeStyleKey("/s/FHIRI/forms/new")).toBe("forms");
  });

  test("maps issues, calendar, meetings, space, directory, guide, and full routes", () => {
    expect(routeStyleKey("/s/FHIRI/issues")).toBe("issues");
    expect(routeStyleKey("/issues")).toBe("issues");
    expect(routeStyleKey("/t/FHIR")).toBe("issues");
    expect(routeStyleKey("/browse/FHIR-1")).toBe("issues");

    expect(routeStyleKey("/calendar")).toBe("calendar");
    expect(routeStyleKey("/s/FHIRI/calendar")).toBe("calendar");

    expect(routeStyleKey("/meetings")).toBe("meetings");
    expect(routeStyleKey("/meetings/2026-05")).toBe("meetings");

    expect(routeStyleKey("/s/FHIRI")).toBe("space");
    expect(routeStyleKey("/pages/123")).toBe("space");

    expect(routeStyleKey("/community")).toBe("directory");
    expect(routeStyleKey("/directory")).toBe("directory");
    expect(routeStyleKey("/people")).toBe("directory");

    expect(routeStyleKey("/guide")).toBe("guide");
    expect(routeStyleKey("/help")).toBe("guide");

    expect(routeStyleKey("/ballots")).toBe("full");
    expect(routeStyleKey("/analytics")).toBe("full");
    expect(routeStyleKey("/inbox")).toBe("full");
    expect(routeStyleKey("/")).toBe("full");
  });
});
