# Workspace discovery, round 1

Run queries.json unchanged through ordinary global search. Pass only query, simulated clock, time zone and optional current space. Search Task, Composition and Appointment every time. Space is context, never a filter. Never pass a goal, expected type or ID into retrieval. No input-specific rules. Use the supplied snapshot as-is even where source edits postdate the simulated clock.

Return results.json keyed by input ID. Each value contains issues, pages and calls arrays in display order, up to ten per type. Include id, title, identifying context and date as displayed. Return the whole first page including empty sections. If presenting a mixed list instead, provide its complete first 30 with types and visible order. Omit bodies, secrets and implementation identifiers. An independent reviewer gets the first page and task descriptions separately.

Measure elapsed time to the complete page including hydration and ranking. No result cache. Report first pass separately then ten passes rotating the starting query. Include raw milliseconds per input, pooled median and p95, hardware, concurrency, data counts, errors and measurement boundary. Keep latency separate from quality. Cross-host numbers are descriptive.

Use both gzip NDJSON files in an isolated database. Verify SHA256SUMS before loading. These are search projections of approved public demo pages, four issue trackers and publicly listed calls. Group names are space codes. Narratives include up to 4096 characters of cleaned body text. Status is simplified. No revision history, comments, personal activity or meeting links. Keep the corpus and outputs private and outside version control.
