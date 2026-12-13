# Issue workbench UX audit

Run `node scripts/check-issue-workbench.cjs --workspace` with Playwright Core, Bun, Chromium and the seeded local rehearsal on port 8798. The script overlays the workspace JS and CSS, blocks external requests, writes and WebSockets, and prints only aggregate measurements. Omit `--workspace` to check an already updated server.

## Findings and changes

- Opening an issue left focus on a row that disappears at phone widths. Stepping to another issue destroyed the focused control. The preview now focuses Back to results on entry, keeps its controls mounted, announces the position and resets its scroll position. Escape and browser Back restore focus to the selected row when it remains in the results.
- Add filter focused Close. Dismissing the filter and workflow left focus on the document body. Issue dialogs now use native initial focus and close before unmount. Query suggestions expose the selected option to assistive technology and scroll within the popup.
- Long Markdown descriptions blocked the first preview paint. Descriptions over 3,000 characters now wait for the same 125 ms pause as secondary preview requests. Moving on sooner skips that work. The parser and sanitizer still run on the main thread once the selection settles.
- Empty embedded searches no longer offer to open zero results.

## Rehearsal

The first FHIR result had a description of about 10,300 rendered characters. The table records single observations in milliseconds from Enter to the second animation frame. These timings approximate initial visual response. They exclude time to finish rendering deferred content and vary with host load and the first issue returned.

| Chromium viewport | Theme | CPU slowdown | Before | After |
| --- | --- | --- | ---: | ---: |
| 1366 × 850 | Light | None | 118 | 68 |
| 1024 × 850 | Dark | None | — | 47 |
| 390 × 850 | Dark | 4× | 228 | 159 |
| 320 × 640 | Light | 4× | 278 | 135 |

The four layouts passed keyboard stepping and return, filter search, suggestion acceptance by keyboard and pointer, and workflow matrix navigation on FHIR-60118. The workflow dialog stayed in place across view changes. The script checks for horizontal clipping in the preview, filters and dialog body while allowing intentional table scrolling.

Phone runs use Chromium touch emulation. Real Android keyboards, screen readers, iOS and concurrent changes during preview remain unverified.
