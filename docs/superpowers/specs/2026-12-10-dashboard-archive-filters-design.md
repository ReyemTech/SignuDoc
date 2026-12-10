# Dashboard archive filters design

**Status:** Approved by owner

**Scope:** Dashboard visibility only. Personal folders and tags are a separate design and PR.

## Problem

The dashboard's default `All` view currently includes voided envelopes and
envelopes that are waiting for scheduled deletion. These are finished or
pending-removal records that should not crowd the regular working list. People
must still be able to reach them intentionally from the dashboard filter
switcher.

## Current behavior

- The dashboard page parses `view`, `q`, and `page`, then loads a 48-item page
  through one of the user, team, or administrator list functions. Its page and
  query construction is in `src/app/(app)/dashboard/page.tsx:17-54,56-103`.
- The shared list query applies scope, optional status, and search before
  `ORDER BY`, `LIMIT`, and `OFFSET`; it currently has no archive or scheduled
  deletion predicate. See `src/lib/envelopes.ts:2298-2403`.
- The list filter schema supports an optional envelope status, search, page,
  and page size. See `src/lib/schemas/envelope.ts:120-125`.
- The filter switcher currently has `All`, `Draft`, `Sent`, `Completed`,
  `Declined`, and `Voided`, while `DashboardShell` filters only the already
  loaded page in the browser. See
  `src/components/dashboard/dashboard-documents-surface.tsx:46-69,208-237`
  and `src/components/dashboard/dashboard-shell.tsx:40-63`.
- Dashboard search is server-backed on form submission, but typing also
  narrows only the current page. The search UI describes Enter as searching all
  envelopes (`dashboard-documents-surface.tsx:241-242`).
- Scheduled deletion is stored in
  `public.scheduled_envelope_deletions`; a request is active exactly while
  `cancelled_at IS NULL`. `delete_after` is the cleanup due time, not the
  definition of whether a request is active. See
  `db/migrations/20261118110000_scheduled_envelope_deletions.sql:7-35` and
  `src/lib/envelope-deletion.ts:240-260,650-660`.

## Proposed behavior

Add one URL-backed dashboard filter dimension with these choices:

| Filter                     | Rows shown                                                                                                                                  |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **All** (default)          | The selected Mine / My team / Everyone scope, excluding every `voided` envelope and every active scheduled deletion.                        |
| Existing status filters    | Rows with that status, excluding active scheduled deletions. `Voided` therefore shows voided envelopes that are not scheduled for deletion. |
| **Scheduled for deletion** | Rows with a schedule whose `cancelled_at IS NULL`, regardless of whether `delete_after` is in the past or future.                           |

This makes the scheduled-deletion filter take precedence over status filters,
so an envelope appears in exactly one dashboard filter bucket. The filter does
not imply that an overdue row will be kept or that deletion is guaranteed; it
only reflects the active database request awaiting cleanup. Cancelling a
schedule removes the envelope from that bucket on the next query. A voided
envelope without an active deletion request remains available from `Voided`.

Keep the existing Mine / My team / Everyone authorization and visibility rules.
The archive predicate must be composed with those scope predicates, never used
to expand access to another sender's private draft.

## Query and URL design

1. Extend the dashboard list filter contract with a validated dashboard filter
   value (or equivalent explicit archive selector). Do not overload the public
   envelope status type with a synthetic database status.
2. Apply the selected filter in SQL before ordering, limit, and offset. For
   active schedules, use an `EXISTS`/`NOT EXISTS` predicate against
   `scheduled_envelope_deletions` on `envelope_id` and `cancelled_at IS NULL`.
   Do not test `delete_after` when deciding whether a row belongs in the
   scheduled-deletion bucket.
3. Make the selected filter URL-backed alongside the existing `view`, `q`,
   and `page` parameters. Filter changes preserve view and search and reset the
   page to 1. Pagination preserves all selected filters and search terms.
4. Search and filter results must be applied by the server before pagination.
   Keep the existing search submit behavior; client-side live filtering may
   only be retained as a clearly provisional preview and must not determine
   result counts or page availability.
5. Continue sorting by `created_at DESC, id DESC` and retain the existing
   `limit + 1` has-more check.

No schema migration is expected: the schedule table and its primary key already
support the predicates. Avoid adding archive state to envelope rows, since it
can be derived from status and the active schedule record.

## Empty states

If the default query returns no visible rows, the page should not imply that
the user has never had envelopes when records only exist in Voided or
Scheduled for deletion. Show a dashboard-specific empty result with the
available archive filters, or determine whether the scoped user has any rows
before choosing the first-run empty state. Keep the existing first-run CTA when
there are truly no envelopes in scope.

## Acceptance criteria

- Default `All` never returns `voided` envelopes or envelopes with an active
  deletion schedule.
- `Voided` returns voided envelopes without an active deletion schedule;
  active schedules are shown only in `Scheduled for deletion`.
- `Scheduled for deletion` includes both future and overdue active schedules,
  and excludes cancelled schedules even if their cancellation notice is still
  pending.
- The predicates are applied before page slicing, so records do not disappear
  only because an earlier page contained excluded rows, and `hasMore` is
  correct for each filter.
- Status, search, view scope, and page parameters compose without leaking
  another user's draft or matching a record outside the selected scope.
- Selecting a filter resets pagination; following next/previous page links
  preserves filter, search, and Mine / My team / Everyone selection.
- Cancelled schedules stop matching `Scheduled for deletion` without waiting
  for `cancel_notified_at`.
- The default empty state distinguishes a truly empty scope from a scope whose
  records are all hidden by the default archive rules.

## Focused verification

- Extend database list tests for Mine, My team, and administrator scopes with
  regular, voided, active-schedule, overdue-schedule, and cancelled-schedule
  rows.
- Cover page boundaries and `hasMore` when excluded rows are interspersed with
  visible rows; cover search composed with each archive filter.
- Add dashboard-level coverage for parsing/serializing filter URLs, resetting
  page to 1 on filter changes, and preserving the filter in pagination links.
- Run the repository's focused tests and full CI checks after implementation;
  this design phase does not change application code.

## Decision requested

Approve the mutually exclusive bucket behavior above: actively scheduled
deletions appear only under **Scheduled for deletion**, including voided ones;
the **Voided** filter contains voided envelopes without an active deletion
request. Also approve the archive-aware empty-state treatment.
