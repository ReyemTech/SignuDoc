import assert from "node:assert/strict";
import test from "node:test";

import {
  dashboardFilterHref,
  dashboardInitialState,
  dashboardPageHref,
  parseDashboardFilter,
} from "./dashboard-filter.ts";
import { envelopeListFiltersSchema } from "./schemas/envelope.ts";

const folderId = "8de1206b-d634-441d-b01f-68b07ab7bc85";
const tagId = "cbd2ae07-5228-4558-aadb-f2e5eede3537";

test("dashboard filter parser accepts known values and defaults absent or invalid values to all", () => {
  const values = [
    "all",
    "draft",
    "sent",
    "completed",
    "declined",
    "voided",
    "scheduled-deletion",
  ] as const;
  for (const value of values) assert.equal(parseDashboardFilter(value), value);
  assert.equal(parseDashboardFilter(undefined), "all");
  assert.equal(parseDashboardFilter("unknown"), "all");
  assert.equal(parseDashboardFilter("VOIDED"), "all");
});

test("dashboard filter href preserves view and search and resets pagination", () => {
  assert.equal(
    dashboardFilterHref({
      view: "team",
      search: "lease",
      filter: "scheduled-deletion",
    }),
    "/dashboard?view=team&q=lease&filter=scheduled-deletion",
  );
});

test("dashboard page href preserves filter view and search and omits defaults", () => {
  assert.equal(
    dashboardPageHref({
      view: "all",
      search: "lease & sign",
      filter: "voided",
      page: 2,
    }),
    "/dashboard?view=all&q=lease+%26+sign&filter=voided&page=2",
  );
  assert.equal(
    dashboardPageHref({ view: "mine", search: "", filter: "all", page: 1 }),
    "/dashboard",
  );
});

test("dashboard organization filters parse UUIDs and accept unfiled only for folders", () => {
  const ids = envelopeListFiltersSchema.parse({
    folderId: folderId.toUpperCase(),
    tagId: tagId.toUpperCase(),
  });
  assert.equal(ids.folderId, folderId);
  assert.equal(ids.tagId, tagId);
  assert.equal(
    envelopeListFiltersSchema.parse({ folderId: "unfiled" }).folderId,
    "unfiled",
  );
  assert.equal(
    envelopeListFiltersSchema.parse({ folderId: "unknown", tagId }).folderId,
    undefined,
  );
  assert.equal(
    envelopeListFiltersSchema.parse({ folderId: "unknown", tagId }).tagId,
    tagId,
  );
  assert.equal(
    envelopeListFiltersSchema.parse({ tagId: "unfiled" }).tagId,
    undefined,
  );
  assert.equal(
    envelopeListFiltersSchema.parse({ tagId: "unknown" }).tagId,
    undefined,
  );
});

test("dashboard organization selection preserves other filters and resets to page one", () => {
  const input = {
    view: "team" as const,
    search: "lease",
    filter: "scheduled-deletion" as const,
    folderId: "unfiled",
    tagId,
    page: 3,
  };
  assert.equal(
    dashboardFilterHref(input),
    `/dashboard?view=team&q=lease&filter=scheduled-deletion&folder=unfiled&tag=${tagId}`,
  );
});

test("dashboard page navigation preserves folder and tag and omits unselected defaults", () => {
  const input = {
    view: "all" as const,
    search: "lease & sign",
    filter: "voided" as const,
    page: 2,
  };
  assert.equal(
    dashboardPageHref({ ...input, folderId, tagId }),
    `/dashboard?view=all&q=lease+%26+sign&filter=voided&folder=${folderId}&tag=${tagId}&page=2`,
  );
  assert.equal(
    dashboardPageHref({
      view: "mine",
      search: "",
      filter: "all",
      page: 1,
      folderId: undefined,
      tagId: undefined,
    }),
    "/dashboard",
  );
});

test("dashboard initial state distinguishes archive-only from truly empty scopes", () => {
  const base = {
    envelopeCount: 0,
    filter: "all" as const,
    page: 1,
    search: "",
  };
  assert.equal(
    dashboardInitialState({ ...base, hasAnyInScope: false }),
    "empty",
  );
  assert.equal(
    dashboardInitialState({ ...base, hasAnyInScope: true }),
    "archive-empty",
  );
  assert.equal(
    dashboardInitialState({ ...base, hasAnyInScope: false, search: "lease" }),
    "default",
  );
  assert.equal(
    dashboardInitialState({ ...base, hasAnyInScope: false, page: 2 }),
    "default",
  );
  assert.equal(
    dashboardInitialState({ ...base, hasAnyInScope: false, filter: "voided" }),
    "default",
  );
  assert.equal(
    dashboardInitialState({
      ...base,
      hasAnyInScope: false,
      filter: "scheduled-deletion",
    }),
    "default",
  );
});

test("an empty dashboard organization selection is treated as a filtered view", () => {
  const base = {
    envelopeCount: 0,
    filter: "all" as const,
    hasAnyInScope: true,
    page: 1,
    search: "",
  };
  assert.equal(dashboardInitialState({ ...base, folderId }), "default");
  assert.equal(dashboardInitialState({ ...base, tagId }), "default");
});
