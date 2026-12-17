// Replay dynamic JSON responses in memory after the timed run. Excludes
// static assets and analytics. Check decoded bytes with a different decoder.
import assert from "node:assert/strict";
import { gunzipSync } from "node:zlib";

export function compareCompression(samples:string[]) {
  const encoders = [
    { name:"default", run:(s:string) => Bun.gzipSync(s) },
    ...([1, 2, 3, 4, 5, 6] as const).flatMap(level => [
      { name:"zlib-" + level, run:(s:string) => Bun.gzipSync(s,{library:"zlib",level}) },
      { name:"libdeflate-" + level, run:(s:string) => Bun.gzipSync(s,{library:"libdeflate",level}) },
    ]),
  ];
  const results = encoders.map(({name})=>({name, bytes:0, times:[] as number[]}));
  assert(samples.length);
  for (let pass=0; pass<=encoders.length; pass++) {
    for (let k=0; k<encoders.length; k++) {
      const i = (k + pass) % encoders.length;
      const {run} = encoders[i];
      const result = results[i];
      const start = performance.now();
      let bytes=0;
      for (const sample of samples) {
        const data=run(sample);
        bytes+=data.byteLength;
        if (!pass) assert.equal(gunzipSync(data).toString("utf8"),sample);
      }
      if (!pass) result.bytes=bytes;
      else {
        result.times.push(performance.now()-start);
        assert.equal(bytes,result.bytes);
      }
    }
  }
  return {
    samples:samples.length, decoded:samples.reduce((sum,s)=>sum+Buffer.byteLength(s),0),
    results:results.map(r=>({name:r.name,bytes:r.bytes,medianMs:Math.round(r.times.sort((a,b)=>a-b)[Math.floor(r.times.length / 2)]*10)/10})),
  };
}
