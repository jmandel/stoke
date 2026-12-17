import { expect, test } from "bun:test";
import { SearchWindows } from "./windows";

test("only identical, public read windows share work and failed reads can retry", async () => {
  const windows = new SearchWindows();
  let loads = 0;
  const read = (snapshot = "1:2:", generation = "g", scopes = ["public"], only?: string[], value = "A", epoch = "1") =>
    windows.get(snapshot, generation, { scopes, only, epoch }, { sql: "query", values: [value] }, async () => {
      const version = ++loads;
      if (version === 1) throw Error("timed out");
      return [{key: "Task/a", version}];
    }).then(rows => rows[0].version);
  await expect(read()).rejects.toThrow("timed out");
  expect(await Promise.all([read(),read()])).toEqual([2,2]);
  expect(await read(undefined,undefined,undefined,undefined,"A","other-reader")).toBe(2);
  expect(await read("1:3:")).toBe(3);
  expect(await read(undefined,"g2")).toBe(4);
  expect(await read(undefined,undefined,["public","ops"])).toBe(5);
  expect(await read(undefined,undefined,["public","ops"])).toBe(6);
  expect(await read(undefined,undefined,["public"],[])).toBe(7);
  expect(await read(undefined,undefined,undefined,undefined,"B")).toBe(8);
});

test("large traversals coalesce while in flight without retaining their rows", async () => {
  const windows = new SearchWindows();
  let loads = 0;
  const scan = () => windows.get("1:2:", "g", {scopes:["public"],epoch:"1"},
    {sql:"select ordered",values:[]}, async () => {
      const version = ++loads;
      return Array.from({length:1001},(_,i)=>({key:"Task/"+i,version}));
    });
  const [first,second] = await Promise.all([scan(),scan()]);
  expect(first).toBe(second);
  expect((await scan())[0].version).toBe(2);
});

test("retention is bounded by both hit count and query count", async () => {
  for (const [size,capacity] of [[1000,32],[1,128]]) {
    const windows = new SearchWindows();
    let loads = 0;
    const scan = (i:number) => windows.get("s","g",{scopes:["public"], epoch:"1"},
      {sql:"ordered",values:[String(i)]}, async () => {
        loads++;
        return Array(size).fill({key:"Task/a",version:1});
      });
    for (let i=0;i<capacity;i++) await scan(i);
    await scan(0);
    expect(loads).toBe(capacity);
    await scan(capacity);
    await scan(0);
    expect(loads).toBe(capacity+2);
  }
});
