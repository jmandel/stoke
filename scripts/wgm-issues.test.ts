import {expect,test} from "bun:test";
import {decisionSlots} from "./wgm-issues";

test("90-minute rehearsal gives every room 15 decisions across its 150 agenda items",()=>{
  const slots = decisionSlots(3000,300,20);
  expect(slots.size).toBe(300);
  for (let group=0;group<20;group++) {
    const reads = [...slots.keys()].filter(i=>i%20===group).map(i=>Math.floor(i/20));
    expect(reads.map(r=>Math.floor(r/10))).toEqual(Array.from({length:15},(_,i)=>i));
  }
  for (const [reads,votes,groups] of [[1,1,1],[2,1,2],[40,4,20],[100,10,20]])
    expect(decisionSlots(reads,votes,groups).size).toBe(votes);
});
