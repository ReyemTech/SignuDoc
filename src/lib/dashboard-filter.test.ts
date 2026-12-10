import assert from "node:assert/strict";
import test from "node:test";

import {
  dashboardFilterHref,
  dashboardInitialState,
  dashboardPageHref,
  parseDashboardFilter,
} from "./dashboard-filter.ts";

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
