import type { DashboardView } from "../components/dashboard/dashboard-documents-surface.tsx";
import type { DashboardEnvelopeFilter } from "./schemas/envelope.ts";

const dashboardFilters = new Set<DashboardEnvelopeFilter>([
  "all",
  "draft",
  "sent",
  "completed",
  "declined",
  "voided",
  "scheduled-deletion",
]);

export function parseDashboardFilter(
  value: string | undefined,
): DashboardEnvelopeFilter {
  return value && dashboardFilters.has(value as DashboardEnvelopeFilter)
    ? (value as DashboardEnvelopeFilter)
    : "all";
}

type DashboardUrlInput = {
  filter: DashboardEnvelopeFilter;
  search: string;
  view: DashboardView;
};

function dashboardQuery(
  { filter, search, view }: DashboardUrlInput,
  page?: number,
) {
  const query = new URLSearchParams();
  if (view !== "mine") query.set("view", view);
  if (search) query.set("q", search);
  if (filter !== "all") query.set("filter", filter);
  if (page !== undefined && page !== 1) query.set("page", String(page));
  const serialized = query.toString();
  return serialized ? `/dashboard?${serialized}` : "/dashboard";
}

export function dashboardFilterHref(input: DashboardUrlInput): string {
  return dashboardQuery(input);
}

export function dashboardPageHref(
  input: DashboardUrlInput & { page: number },
): string {
  return dashboardQuery(input, input.page);
}

export function dashboardInitialState(input: {
  envelopeCount: number;
  filter: DashboardEnvelopeFilter;
  hasAnyInScope: boolean;
  page: number;
  search: string;
}): "archive-empty" | "default" | "empty" {
  if (
    input.envelopeCount === 0 &&
    input.filter === "all" &&
    input.page === 1 &&
    input.search === ""
  ) {
    return input.hasAnyInScope ? "archive-empty" : "empty";
  }
  return "default";
}
