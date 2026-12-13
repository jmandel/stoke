import { expect, test } from "bun:test";
import { llmsFull, llmsShort } from "./llms";
import { simulationNotice } from "../simulation";

test("the public demo identifies simulated writes in every agent entry point", async () => {
  const context = { publicUrl: "https://stoke.exe.xyz", read: async () => undefined, writable: [], githubEnabled: false };
  for (const guide of [await llmsShort(context), await llmsFull(context), await llmsFull(context, "issues")]) {
    expect(guide.split("\n").slice(0, 4).join("\n")).toContain(simulationNotice);
  }
  for (const publicUrl of ["http://127.0.0.1:8798", "https://stoke-load.exe.xyz", "https://stoke.exe.xyz.example.org"]) {
    expect(await llmsShort({ ...context, publicUrl })).not.toContain(simulationNotice);
  }
});
