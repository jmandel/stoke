import React from "react";

// The space alias and the resolved page share the same loading geometry.
export function PageLoading() {
  return <div className="page-loading" role="status" aria-label="Loading page">
    <div/><div/><div/><div/>
  </div>;
}
