import React from "react";
import { IssueList } from "./IssueList";

export function SearchView() {
  return <div className="page search-page"><IssueList urlKey="q" heading="Issues" /></div>;
}
