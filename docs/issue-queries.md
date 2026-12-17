# Searching Stoke issues

Open [Issues](https://stoke.exe.xyz/issues) and choose **Query guide**. Choose an example to load it into the editor. **Run query** applies it. Copy the resulting URL to share the search. Each reader sees the issues available to them.

## Start with a queue

[Find open Orders & Observations issues](https://stoke.exe.xyz/issues?q=workgroup%20%3D%20OO%20AND%20done%20%3D%20false) across trackers.

```
workgroup = OO AND done = false
```

The official home key `OO` and the name `"Orders & Observations"` identify the same group. The fields `responsible`, `workgroup` and `accelerator` all search that one assignment. The spelling does not filter the kind of group. Use `responsible IS EMPTY` for issues without an assigned group and `assignee IS EMPTY` for issues without an individual assignee.

## Choose a level of detail

Open **Query guide → Status lookup**. Select a tracker. Each row shows a workflow status, its code and its category. Click any cell to load that query. The same status can belong to different categories in different trackers. For example, FHIR puts Submitted in In progress and FMG puts it in To do.

| Question | Query |
| --- | --- |
| Which FHIR issues are waiting for input? | `tracker = FHIR AND status = "Waiting for Input"` |
| How do I use its exact code? | `tracker = FHIR AND statusCode = waiting-for-input` |
| Which issues are in any active workflow step? | `statusCategory = "In progress"` |
| Which are open, including work that hasn't started? | `statusCategory IN ("To do", "In progress")` or `done = false` |
| Which are finished? | `statusCategory = Done` or `done = true` |

A status called Done is one specific workflow step. The Done category includes other steps such as Applied and Published. The category keys `new`, `indeterminate` and `done` also work.

## Refine the results

[Find recently updated FHIR issues](https://stoke.exe.xyz/issues?q=tracker%20%3D%20FHIR%20AND%20updated%20%3E%3D%20-7d%20ORDER%20BY%20updated%20DESC) and add conditions before `ORDER BY`.

```
tracker = FHIR AND updated >= -7d
AND (summary ~ "patient" OR priority IN (High, Highest))
ORDER BY updated DESC
```

Use `AND` to require both conditions and `OR` for alternatives. Group alternatives in parentheses. `summary ~` searches the title. `text ~` includes descriptions. Use **Ctrl + Space** for suggestions, **Tab** to accept one and **Ctrl + Enter** or **⌘ + Enter** to run. You can also switch to **Filters → Add filter** to pick values without typing the query.
