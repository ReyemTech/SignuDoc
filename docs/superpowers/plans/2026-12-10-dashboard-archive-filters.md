# Dashboard Archive Filters Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep voided and actively scheduled-for-deletion envelopes out of the dashboard's default listing while providing explicit server-filtered views for each.

**Architecture:** Add a validated dashboard filter contract and pure URL/state helpers, then apply the selected filter in the existing envelope list SQL before ordering and pagination. Make the filter URL-backed in the dashboard, and distinguish a genuinely empty scope from a scope containing only envelopes hidden by the default filter.

**Tech Stack:** Next.js 16 App Router, TypeScript, Zod, PostgreSQL via `pg`, Node's built-in test runner.

**Spec:** `docs/superpowers/specs/2026-12-10-dashboard-archive-filters-design.md`

## Global Constraints

- Only an active schedule with `scheduled_envelope_deletions.cancelled_at IS NULL` matches Scheduled for deletion; ignore `delete_after` and cancellation-notice state.
- The mutually exclusive Scheduled for deletion bucket takes precedence over status filters, including Voided.
- Apply scope, filter, and search in SQL before `ORDER BY`, `LIMIT`, and `OFFSET`.
- Preserve Mine / My team / Everyone access rules, including the rule that another person's drafts stay private.
- Filter changes reset to page 1; pagination preserves filter, search, and view.
- Do not add a migration or persist a duplicate archive flag; deletion state is derived from the schedule table.
- Keep this work limited to dashboard visibility and its tests; personal folders and tags are separate.
- Open the pull request against the ReyemTech fork only.

## Review Focus

- **Cancelled schedules awaiting their notice:** they must not match Scheduled for deletion. Pin this with `scheduled deletion filter includes overdue active requests and excludes cancelled requests awaiting notice` in Task 2.
- **Overdue active requests:** `delete_after <= now` still belongs in Scheduled for deletion until cleanup removes the active row. Pin this with the same Task 2 test.
- **Filter before page slicing:** interspersed voided/scheduled rows must not create sparse pages or incorrect `hasMore`. Pin this with `dashboard filters are applied before pagination and search` in Task 2.
- **Scope and draft visibility:** Mine, My team, and Everyone keep their existing access boundaries. Pin this with `dashboard archive filters preserve Mine, My team, and Everyone scopes` in Task 2.
- **Missing or malformed URL state and archive-only empty scopes:** default to All without losing filter state in links, and distinguish hidden records from a truly empty scope. Pin this with the URL and initial-state tests in Task 1.

---

## File Map

- Create `src/lib/dashboard-filter.ts` for validated filter parsing, URL generation, and the pure initial-state decision.
- Create `src/lib/dashboard-filter.test.ts` for URL, parsing, and empty-state tests.
- Modify `src/lib/schemas/envelope.ts` to define the dashboard-only filter enum and add an optional dashboard filter to `envelopeListFiltersSchema` without changing behavior for existing callers that omit it.
- Modify `src/lib/envelopes.ts` to apply the dashboard filter in SQL and expose whether any envelope exists in the caller's scope when the filtered page is empty.
- Modify `src/lib/team-access.dbtest.ts` to cover filter semantics, scope, search, and pagination against PostgreSQL using its existing team fixture and database helpers.
- Modify `src/app/(app)/dashboard/page.tsx` to parse and pass the filter, preserve it in pagination links, and select the correct initial state.
- Modify `src/components/dashboard/dashboard-documents-surface.tsx` to render labels for the new filter and preserve the filter as a hidden search parameter.
- Modify `src/components/dashboard/dashboard-shell.tsx` to use server-selected filter state and navigate when the filter changes.

## Interfaces

- `DashboardEnvelopeFilter` in `src/lib/schemas/envelope.ts` is the union `"all" | "draft" | "sent" | "completed" | "declined" | "voided" | "scheduled-deletion"`.
- `EnvelopeListFilters.dashboardFilter?: DashboardEnvelopeFilter` is optional. If omitted, list functions retain their current behavior; the dashboard always supplies a parsed filter.
- `parseDashboardFilter(value: string | undefined): DashboardEnvelopeFilter` in `src/lib/dashboard-filter.ts` returns `"all"` for absent or invalid values.
- `dashboardFilterHref(input: { filter: DashboardEnvelopeFilter; search: string; view: DashboardView }): string` returns a dashboard URL with the selected filter and current search/view, without a page parameter.
- `dashboardPageHref(input: { filter: DashboardEnvelopeFilter; page: number; search: string; view: DashboardView }): string` returns a dashboard URL preserving all state; omit default `filter=all`, `view=mine`, empty search, and `page=1` from the URL.
- `dashboardInitialState(input: { envelopeCount: number; filter: DashboardEnvelopeFilter; hasAnyInScope: boolean; page: number; search: string }): "archive-empty" | "default" | "empty"` returns `empty` only for a truly empty initial All scope; returns `archive-empty` when the unfiltered scope has rows but the initial All result hides them; all searched, paged, or explicitly filtered empty results use `default`.
- `DashboardEnvelopePage.hasAnyInScope: boolean` is true when at least one envelope exists in the selected Mine / My team / Everyone scope, regardless of the dashboard filter and search.

### Task 1: Filter contract and pure dashboard URL/state helpers

**Files:**

- Create: `src/lib/dashboard-filter.ts`
- Create: `src/lib/dashboard-filter.test.ts`
- Modify: `src/lib/schemas/envelope.ts:120-125`

**Interfaces:**

- Produces the `DashboardEnvelopeFilter`, `parseDashboardFilter`, `dashboardFilterHref`, `dashboardPageHref`, and `dashboardInitialState` interfaces listed above.
- Adds optional `dashboardFilter` to `EnvelopeListFilters`; `status` remains available for existing non-dashboard uses.

- [x] **Step 1: Write failing URL, parser, and empty-state tests**

Add these tests to `src/lib/dashboard-filter.test.ts`:

1. `dashboard filter parser accepts known values and defaults absent or invalid values to all`: assert all seven accepted values round-trip; `undefined`, `"unknown"`, and `"VOIDED"` return `"all"`.
2. `dashboard filter href preserves view and search and resets pagination`: input `view: "team"`, `search: "lease"`, `filter: "scheduled-deletion"`; assert `/dashboard?view=team&q=lease&filter=scheduled-deletion` with no `page` parameter.
3. `dashboard page href preserves filter view and search and omits defaults`: assert a later page retains `view=all`, encoded `q`, `filter=voided`, and `page=2`; assert default Mine/All/empty-search/page-1 serializes to `/dashboard`.
4. `dashboard initial state distinguishes archive-only from truly empty scopes`: assert initial All with zero filtered rows and `hasAnyInScope: false` is `empty`; the same input with `hasAnyInScope: true` is `archive-empty`; searched, later-page, or explicitly filtered empty input is `default`.

- [x] **Step 2: Run the new tests and verify they fail**

Run: `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test src/lib/dashboard-filter.test.ts`

Expected: FAIL because the helper module and exports are not implemented.

- [x] **Step 3: Implement the validated filter schema and pure helpers**

In `src/lib/schemas/envelope.ts`, define `dashboardEnvelopeFilterSchema` as the seven-value enum and export `DashboardEnvelopeFilter`; add `dashboardFilter: dashboardEnvelopeFilterSchema.optional()` to `envelopeListFiltersSchema`. In `src/lib/dashboard-filter.ts`, implement the five exact exports in Interfaces; serialize query parameters in the order `view`, `q`, `filter`, `page` and omit defaults.

- [x] **Step 4: Run the helper tests and verify they pass**

Run: `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test src/lib/dashboard-filter.test.ts`

Expected: PASS for all four tests.

### Task 2: SQL filtering and database coverage

**Files:**

- Modify: `src/lib/envelopes.ts:2257-2403`
- Modify: `src/lib/team-access.dbtest.ts` (existing `createEnvelope`, `listed`, and dashboard list tests)
- Modify: `src/app/(app)/dashboard/page.tsx` (set `hasAnyInScope: false` on the unauthenticated fallback)

**Interfaces:**

- Consumes `DashboardEnvelopeFilter` from Task 1 through `EnvelopeListFilters.dashboardFilter`.
- Produces `DashboardEnvelopePage.hasAnyInScope`, preserving `envelopes` and `hasMore`.
- List calls that omit `dashboardFilter` retain their pre-feature SQL behavior.

- [x] **Step 1: Add failing database tests for default/status/scheduled semantics**

Add `dashboard default and status filters hide voided and actively scheduled envelopes` to `src/lib/team-access.dbtest.ts`. Seed a visible completed row, an unscheduled voided row, a scheduled completed row, and a scheduled voided row. Assert All returns only the visible completed row; Voided returns only the unscheduled voided row; Scheduled for deletion returns both scheduled rows.

- [x] **Step 2: Add failing database tests for overdue, cancellation, and pagination/search**

Add `scheduled deletion filter includes overdue active requests and excludes cancelled requests awaiting notice`: create future and overdue rows with `cancelled_at = NULL`, plus a cancelled row with `cancel_notified_at = NULL`; assert only the first two match. Add `dashboard filters are applied before pagination and search`: interleave hidden and visible rows by creation time, call with `limit: 1`, `page: 1` and `page: 2`, and a search term; assert each page is dense, sorted, and returns correct `hasMore` after all filters.

- [x] **Step 3: Add failing database coverage for Mine, My team, and Everyone**

Add `dashboard archive filters preserve Mine, My team, and Everyone scopes`: seed matching owner, teammate, unrelated-team, administrator, and teammate-draft rows. Assert a team viewer sees the owner's sent archive records only in the selected archive bucket, Mine sees only the caller's rows, Everyone includes sent rows across the install, and another person's draft never appears.

- [x] **Step 4: Run the focused database file and verify the new cases fail**

Run: `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test --test-concurrency=1 src/lib/team-access.dbtest.ts`

Expected: FAIL in the new dashboard-filter assertions before implementation.

- [x] **Step 5: Implement dashboard predicates before pagination**

In `listEnvelopes` in `src/lib/envelopes.ts`, when `dashboardFilter` is supplied, add:

| Value                                    | SQL behavior                                                     |
| ---------------------------------------- | ---------------------------------------------------------------- |
| `all`                                    | `status <> 'voided'` and `NOT EXISTS` active schedule            |
| `draft`, `sent`, `completed`, `declined` | matching status and `NOT EXISTS` active schedule                 |
| `voided`                                 | `status = 'voided'` and `NOT EXISTS` active schedule             |
| `scheduled-deletion`                     | `EXISTS` active schedule, regardless of status or `delete_after` |

Use a correlated schedule predicate on `scheduled_envelope_deletions.envelope_id = envelopes.id` and `cancelled_at IS NULL`. Append these clauses to the same `WHERE` list as scope and search, before `ORDER BY`, `LIMIT`, and `OFFSET`. When the filtered `rows` array is empty, run a scoped `SELECT EXISTS` using `envelopeListScopeClause(scope)` and return it as `hasAnyInScope`; when rows exist, return `true` without the extra query.

In `src/app/(app)/dashboard/page.tsx`, set `hasAnyInScope: false` on the unauthenticated fallback result so the required `DashboardEnvelopePage` contract remains type-correct until Task 3 wires the selected filter and empty state.

- [x] **Step 6: Run the focused database file and verify it passes**

Run: `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test --test-concurrency=1 src/lib/team-access.dbtest.ts`

Expected: PASS, including all new dashboard filter cases and existing access-control tests.

### Task 3: URL-backed dashboard controls and archive-aware empty state

**Files:**

- Modify: `src/app/(app)/dashboard/page.tsx:24-54,56-132`
- Modify: `src/components/dashboard/dashboard-documents-surface.tsx:10-12,46-69,90-112,208-259,268-279,468-490`
- Modify: `src/components/dashboard/dashboard-shell.tsx:1-115`
- Modify: `src/lib/dashboard-filter.test.ts`

**Interfaces:**

- Consumes Task 1 URL/state helpers and Task 2 `DashboardEnvelopePage.hasAnyInScope`.
- `DashboardShell` receives `filter: DashboardEnvelopeFilter` and `initialState: "archive-empty" | "default" | "empty" | "error"`.
- The filter switcher calls `onFilterChange(filter: DashboardEnvelopeFilter)`; the shell navigates with `dashboardFilterHref` using current search/view.

- [x] **Step 1: Parse and pass the filter in the dashboard server page**

In `src/app/(app)/dashboard/page.tsx`, parse `params.filter` with `parseDashboardFilter`, pass it as `dashboardFilter` to each scope list function, use `dashboardInitialState` with `result.envelopes.length` and `result.hasAnyInScope`, and build both pagination hrefs with `dashboardPageHref` so filter state is retained.

- [x] **Step 2: Render URL-backed filter state and preserve it on search**

In the dashboard surface, replace the local label-only status options with `{ value, label }` options for All, Draft, Sent, Completed, Declined, Voided, and Scheduled for deletion. Pass the selected `filter` from the server. Keep filter controls accessible as buttons with `aria-pressed`; on selection, use `dashboardFilterHref` to navigate while preserving view and current search. Add a hidden `filter` input to the GET search form so Enter preserves the selected filter and resets page naturally because the form omits `page`.

- [x] **Step 3: Remove misleading client-only filtering and render archive-empty state**

In `DashboardShell`, remove local status and search filtering of the current 48-item page; server-provided envelopes are the authoritative filtered page, and the GET form submits the current input. In `DashboardDocumentsPanel`, when `initialState === "archive-empty"`, show “No active envelopes” with copy that points to Voided and Scheduled for deletion filters; keep the existing first-run CTA only for `initialState === "empty"`.

- [x] **Step 4: Run helper and focused database tests**

Run: `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test src/lib/dashboard-filter.test.ts`

Expected: PASS for URL serialization and initial-state coverage.

Run: `node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test --test-concurrency=1 src/lib/team-access.dbtest.ts`

Expected: PASS for server-filtered lists and scoped empty-state availability.

### Task 4: Full verification and review

**Files:**

- Review the Task 1–3 diff; no new source files are expected.
- Include the approved design and completed implementation plan in the feature PR so the decisions and verification recipe travel with the code.

**Interfaces:**

- Consumes the complete dashboard filter flow from URL parser through list query and pagination.
- Produces a verified implementation ready for local review and the fork PR.

- [x] **Step 1: Run all database tests**

Run: `npm run test:db`

Expected: PASS for the full database test suite.

- [x] **Step 2: Run the unit test suite**

Run: `npm test`

Expected: PASS for the full Node test suite.

- [x] **Step 3: Run static checks**

Run: `npm run typecheck && npm run lint && npm run format:check`

Expected: typecheck and lint exit 0, and Prettier checking all changed feature source and planning documents exits 0. Record the full-repository format command's exact exit status. A full-repository formatting failure is acceptable only when every reported path is unchanged from `origin/main`, verified with `git diff --exit-code origin/main -- <reported paths>`. Any warning in a changed feature file must be fixed before completing this step.

Verification result: typecheck and lint passed, as did formatting for changed feature source and planning documents. Whole-repository formatting exited 1 with ten unchanged baseline files outside this feature; comparison against `origin/main` exited 0 for all ten paths. The Task 4 report records the exact paths. Local Codex review remains pending in Step 5.

- [x] **Step 4: Inspect the final diff and review focus**

Run: `git diff --check && git diff --stat && git diff`

Expected: only the file map above changes; confirm every Review Focus test is present and that no upstream files or cluster resources are touched.

Set the design document status to “Approved by owner” and mark completed plan tasks after verification; include both planning artifacts in the final PR.

- [ ] **Step 5: Request local Codex review before pushing**

Run the repository's configured local review against the fork base (`codex review --base origin/main`). Fix all findings at or above P2, rerun affected tests and static checks, then open a dedicated PR against `ReyemTech/SignuDoc` only.
