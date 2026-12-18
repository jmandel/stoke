// Compare every imported ConfiForms save against the direct SQLite site
// projection, without printing contact or form data from either site.
import { isDeepStrictEqual } from "node:util";
import { SQL } from "bun";
import assert from "node:assert/strict";
import { buildSiteForms } from "./prepare";
import { verify } from "./install";
import { assertSiteName } from "../../src/port/sitePolicy";
import { dataOn } from "../../src/wiki/structured";
import { EXT_PAGE } from "../../src/wiki/model";
import { directoryEntry } from "../../src/connectathon/directory";
import { scheduleIds } from "../../src/connectathon/schedule";
assert(process.env.STOKE_ENGINE_REHEARSAL);
const args = process.argv.slice(2);
const siteIdx = args.indexOf("--site");
const site = assertSiteName(siteIdx >= 0 ? args[siteIdx + 1] : args[0] ?? process.env.STOKE_SITE ?? "");
const plan = verify(buildSiteForms(site));
const db = new SQL(process.env.STOKE_ENGINE_REHEARSAL);
try {
  await db.begin("isolation level repeatable read read only", async (tx) => {
    let saves = 0,
      fields = 0,
      linked = 0;
    const seen = new Set();
    const rows = await tx`select key,version,body from revision where key in ${tx([
      ...plan.history.keys(),
    ])} and body like ${"%/imported-form-save%"} order by key,version`;
    for (const { key, body } of rows) {
      const c = JSON.parse(body),
        source = c.extension?.find((e) => e.url === EXT_PAGE.formSave)?.valueReference?.reference;
      if (!source) continue;
      const save = plan.history.get(key).saves.find((q) => "QuestionnaireResponse/" + q.id === source);
      assert(save && !seen.has(source));
      seen.add(source);
      const qr = dataOn(c).qr;
      for (const i of save.item) {
        if (i.linkId === "modifier") assert.equal(i.answer[0].valueString.trim(), c.author[0].display);
        else if (i.linkId === "modifydate") assert.equal(i.answer[0].valueDateTime, c.date);
        else {
          assert(
            isDeepStrictEqual(qr.item.find((j) => j.linkId === i.linkId)?.answer, i.answer),
            "Changed answer on " + key,
          );
          fields++;
        }
      }
      saves++;
    }
    assert.equal(
      saves,
      [...plan.history.values()].reduce((a, h) => a + h.saves.length, 0),
    );
    const pages =
      await tx`select r.key,v.body from resource r join revision v on v.key=r.key and v.version=r.current_version where not r.deleted and r.key in ${tx(
        [...plan.schedules.keys()],
      )}`;
    for (const { key, body } of pages) {
      assert.deepEqual(new Set(scheduleIds(JSON.parse(body))), plan.schedules.get(key));
      linked++;
    }
    assert.equal(linked, plan.schedules.size);
    const tracks =
      await tx`select r.key,v.body from resource r join revision v on v.key=r.key and v.version=r.current_version
      where not r.deleted and r.key in ${tx([...plan.tracks.keys()])}`;
    assert.equal(tracks.length, plan.tracks.size);
    let cancelled = 0;
    for (const { key, body } of tracks) {
      const expected = plan.tracks.get(key);
      const resource = JSON.parse(body);
      const t = directoryEntry(resource, expected.event.slice(12));
      assert(t && t.cancelled === expected.cancelled && !scheduleIds(resource).length, key);
      if (t.cancelled) cancelled++;
    }
    console.log({ saves, fields, linked, tracks: tracks.length, cancelled });
  });
} finally {
  await db.close();
}
