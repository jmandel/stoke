import React from "react";
/** Four geometric marks keep a space recognizable independently of title length. */
export function SpaceMark({code}:{code:string}) {
  const n = ({FHIR:0,FHIRI:1,FMG:2,JIRA:3} as Record<string,number>)[code] ?? code.length%4;
  return <svg className="space-mark" aria-hidden viewBox="0 0 32 32" width="32" height="32">
    <rect width="32" height="32" rx="8" fill={["#f05832","#4351bc","#087f78","#576481"][n]}/>
    <path fill="white" d={[
      "M7 8h19l-4 5H7zm0 7h13l-4 5H7zm0 7h8l-4 4H7z",
      "M6 13 16 6l10 7v5l-10-7-10 7zm0 8 10-7 10 7v5l-10-7-10 7z",
      "M6 10l9-5v10l-9 5zm11 0 9-5v10l-9 5zm-6 12 10-6v6l-10 5z",
      "M6 6h9v9H6zm11 0h9v9h-9zM6 17h9v9H6zm11 0h9v9h-9z"
    ][n]}/>
  </svg>;
}
