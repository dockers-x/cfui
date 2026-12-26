# Workspace performance and interaction review — 2026-12-26

## Scope and coverage

Compared `10d8baf` (already includes route disable/restore) with the changes in this commit.
Tested `/local` with every optional tool enabled and `/cloudflare` signed out and with fixture
accounts. The UI is plain JS, shared `window.cfui` state, CSS variables and markup embedded by
Go from `web/dist/` (see `CLAUDE.md`). No build step, web font, CDN or runtime dependency added.
Reviewed the Modern Web Guidance topics on tabs, reducing content noise, adapting to screen size,
deferred rendering and interaction timing. Kept native controls and the existing focus model.

| Domain | Evidence inspected | Result |
| --- | --- | --- |
| Accessibility | Login gate, tab keys, focus after checks, OAuth setup names, axe-core | Fixed focus and label issues |
| Layout | Six local tabs, console, long lists, 320–1360 CSS px | Fixed off-screen controls and primary action placement |
| Writing | English, Chinese and Japanese tabs, empty states and search scope | Shortened labels; distinguished missing credentials from readiness |
| Typography | CJK fallback, mobile fields, hostnames and log timestamps | Adjusted font stack and field sizes |
| Colors | Light/dark state indicators, focus, timestamps | Corrected low contrast in dark logs |
| UI | Startup, profile save/control, filtering, reorder, logout, account changes, S3 handoff | Fixed destructive and stale transitions |
| Motion | Startup curtain, hidden panels, reduced motion and keyboard | Removed an unintended visibility transition |

## Findings and changes

Paths below are relative to `web/dist/` unless noted. All listed changes are applied.

| Severity | Domain | Location | Before | After | Why |
| --- | --- | --- | --- | --- | --- |
| HIGH | UI | `js/app-tunnel.js:32,350` | Renaming a tunnel reset fields absent from the form; restart stopped the process before saving | Overlay edits on the selected profile; save first, stop only on success with the same selection | Preserve advanced configuration and avoid interrupting a working tunnel |
| HIGH | UI | `js/app-oauth.js:297,569` | Account or zone results could appear after logout or a switch | Ignore replies for an obsolete request, session or zone | Prevent showing data for the wrong identity |
| HIGH | UI | `js/app-services.js:230,375,591` | Late reads could replace an editor's draft or displayed route indexes | Bind reads and writes to a profile and snapshot; freeze refresh on edit | Avoid applying an action to the wrong rule |
| MEDIUM | Layout | `index.html:119,291`, `style.css:759,6739` | Off-screen tabs and start button; long mobile resource strip | Wrap local tabs, put the selected name and action together, offer a permission-aware mobile resource picker | Reach common operations without horizontal scrolling |
| MEDIUM | UI | `js/app-services.js:525,690`, `js/app-oauth.js:10337` | Rebuilt the list on a single check or keystroke | Replace two badges and summary, or toggle row visibility; keep editing rows and input nodes | Keep focus, IME composition and unsaved data; lock reorder on filtered views |
| MEDIUM | Accessibility | `js/app-oauth-setup.js:99,168` | Tooltips overrode visible button names | Use visible text as the name, keep help in `title` | Match speech commands and screen labels |
| MEDIUM | Motion | `style.css:4782`, `boot.css:97` | A universal 0.01 ms duration implicitly transitioned inherited `visibility` on the tab bar | Disable transitions for reduced motion | Keyboard focus could still land on `body` after the curtain disappeared |
| MEDIUM | Writing | `js/app-services.js:262`, `js/app-tunnel.js:619` | Empty profiles appeared linked or ready | Show setup required and link DDNS to credentials | Avoid false confidence in a service that cannot run |
| LOW | Colors | `style.css:3986` | Dark log timestamps failed contrast | Use the log information color | Keep event timing legible |
| LOW | Typography | `style.css:89,141`, `index.html:119` | Long labels competed for space on phones | Locale-aware system sans fonts, shorter section names, larger mobile inputs | Preserve readable labels without downloading a font |

## Measurements

Linux amd64, i5-13500H, Go 1.27.5, Node 26.15.1, Chromium 160.0.8195.19.
Separate loopback processes and SQLite directories; no production database or credentials.
Measurements are local observations, not service-level guarantees. The host was shared; CPU
load varied, especially for unthrottled runs. Percentiles use nearest rank.

### Startup

Build each revision with `CGO_ENABLED=0 go build -trimpath`; set `CFUI_RUN_MODE=both`,
`BIND_HOST=127.0.0.1`, a separate `PORT` and empty `DATA_DIR` for each. Enable Tunnel Manager,
DDNS, MCP and S3 WebDAV. In new browser contexts (zh-CN, 1360×920, reduced motion), measure from
navigation until `html.booting` is removed. The local page still requires configuration and
status. Sum navigation and resource `encodedBodySize` 550 ms later. Reload in the same context
and sum `transferSize` after load + 420 ms. These byte metrics differ: reload includes headers.

| Observation | Before | After |
| --- | ---: | ---: |
| `/local` P50, CDP 10 Mbit/s down, 60 ms latency, 6 visits | 2,341.8 ms | 633.8 ms |
| `/local` P50, loopback, 6 visits | 123.5 ms | 55.6 ms |
| `/cloudflare` P50, loopback, 5 visits | 80.6 ms | 51.5 ms |
| `/local` cold body bytes; requests (API) | 2,336,838; 33 (12) | 241,702; 24 (6) |
| `/cloudflare` cold body bytes | 2,331,395 | 356,471 |
| `/local` reload bytes | 2,346,738 | 11,400 |
| `/cloudflare` reload bytes | 2,339,495 | 10,803 |
| Settings reads on reload with Routes selected | 3 | 1 |

Byte counts are the first visit/reload in each set. On an earlier run the loopback medians were
70.8 → 80.2 ms and 54.9 → 62.8 ms: don't infer a consistent localhost speedup. On the shaped
link, the main wins came from not loading the console on `/local`, serving small WebP images and
precompressing embedded text. Public assets and successful translations use representation-specific
ETags and revalidate across upgrades. Live tunnel data is not cached. Optional services load on
selection; hidden tabs do not keep polling and slow polls don't overlap.

### List interactions

Use 1,000 host rules plus one catch-all, or 1,000 A records named `app-<index>.example.com`.
Mock configuration, check and DNS replies in the browser. For checks, focus and click the first
check button, alternate the result between reachable and timeout, observe row replacement or the
end of `aria-busy`, force layout via `offsetHeight`, and verify the resulting badge. For DNS,
alternate `app` and `app-` in the search field, dispatch `input` and read body height. This is
broad matching, not the cost of hiding all 1,000 rows. No remote latency, paint timing or field INP
is included. Five paired runs, 20 samples each after warmup; the last pair also includes the
unrelated profile-save fix. No runs within these five pairs were discarded.

| Operation | Before P50 / P95 | After P50 / P95 |
| --- | ---: | ---: |
| One rule check (100 samples) | 265.0 / 665.7 ms | 1.6 / 7.1 ms |
| DNS search (100 samples) | 77.7 / 187.6 ms | 1.3 / 3.7 ms |
| First route render (5 samples, P50 only) | 302.9 ms | 58.4 ms |

The **median single-check UI cost** fell about 166×, not the network check or the whole app.
The row and focused control now survive. `content-visibility` skips off-screen rendering where
supported, but initial construction still creates 26,015 descendants. This is not virtualization.

### Go handlers

```sh
go test -run '^$' -bench '^BenchmarkWorkspaceHandlers' -benchtime=1s -count=5 ./internal/server
```

Run the same workload on the baseline by supplying the benchmark via a Go test overlay.
Warm handler, counting writer, no TCP or compression, medians of five runs. The old endpoint
ignored `view=status` and sent complete profiles.

| Request | ns/op before → after | B/op before → after | allocs/op | Response bytes |
| --- | ---: | ---: | ---: | ---: |
| `/api/i18n/zh` | 5,706,007 → 9,500 | 5,043,689 → 32,944 | 44,028 → 10 | 104,440 → 104,812 |
| `/api/tunnels?view=status`, 128 profiles | 218,331 → 121,105 | 94,197 → 93,948 | 524 → 528 | 86,111 → 24,897 |

The translation win is reuse of a parsed, serialized locale, not a faster first parse. Status
polls send 71% fewer bytes without profile secrets; allocations did not improve materially.
`GET /api/tunnels` still returns the full response.

## Verification

```sh
go mod tidy -diff && go mod verify
go test -count=1 ./... && go vet ./... && go test -race -count=1 ./...
node --test web/tests/*.test.cjs
go test -race -count=30 -run '^TestStartSyncTracksJobProgressAndCompletion$' ./internal/s3dav
python3 -B -m unittest discover -s scripts -p 'test_*.py'
git diff --check
```

- All commands passed, including 28 Node and 20 Python tests. Repeating the S3 sync test
  under the race detector 30 times passed after taking the initial job snapshot before the
  worker starts. A fast worker can no longer change the admission response to `completed`.
- Browser layout: 7 screens × 320/390/768/1360 CSS px × zh/en/ja × light/dark. Check document
  overflow, visible controls outside the viewport and the start button below 844 px. Flagged
  combinations 72 → 0 of 168; this includes the old horizontally scrollable tabs, not 72 broken
  pages. At 390×844 in Chinese the start button's bottom moved from y=1,030 to y=287.
- axe-core 4.14.1 WCAG 2.0/2.1 A/AA tags: 3 → 0 flagged scans in 14 Chinese desktop light/dark
  scans. Home, End, arrow keys, Back/Forward and reduced motion tested; the focused-tab check
  failed once in 50 before the visibility fix, zero times in 50 afterwards.
- Login blocks protected requests. Two failed saves issued no controls; successful restart
  produced `PUT → stop → start`. Delayed profile A and account A → B → A replies were ignored.
  Logout during account, zone or overview requests left no selected account or zone. A pending
  refresh preserved the open editor. S3 zone lookup did not replace a different route draft.
  Filtering included disabled routes, prevented reordering and kept **Check all** global.
- Route disable/restore: point the SDK at a local Cloudflare API/DNS fixture via a build overlay.
  Probe HTTP through the real local cloudflared routing engine without restarting that engine:

  ```text
  action                  config  HTTP  live  saved  CNAME
  initial                    v21   200     4      0      1
  disable                    v22   404     3      1      1
  restart cfui               v22   404     3      1      1
  enable                     v23   200     4      0      1
  disable and remove DNS     v24   404     3      1      0
  enable and restore DNS     v25   200     4      0      1
  ```

  Raw restored configuration matched the initial configuration. The restored CNAME retained
  proxy mode, TTL, comment and tags. Here 404 is the test catch-all, not a guaranteed response.
- Upgrade: verify the official v0.10.27 Linux amd64 archive, save a non-default profile and
  feature choices, stop it, use the same SQLite directory and browser with the candidate,
  rename the tunnel, then restart. `log_level=warn`, `log_json=true`, `edge_ip_version=4`,
  HTTP/2 and feature flags survived. SQLite `PRAGMA integrity_check` returned `ok` after each stop.

**Not verified:** public Cloudflare propagation, live DNS caches, external account writes, real
S3 providers, physical mobile devices, other browser engines or assistive technologies. The
layout matrix covers the main screens, not every resource and modal. Back up the stopped
instance's whole `DATA_DIR`; JSON export does not contain the disabled route store.

## Verdict

**Approve** for the inspected scope. No known unresolved high-severity findings in those flows.
