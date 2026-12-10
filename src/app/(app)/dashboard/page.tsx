import { DashboardShell } from "@/components/dashboard/dashboard-shell";
import {
  parseDashboardView,
  type DashboardShellState,
  type DashboardView,
} from "@/components/dashboard/dashboard-documents-surface";
import { isAdminUser } from "@/lib/auth/admin";
import { getAuthSession } from "@/lib/auth/server";
import { getDb } from "@/lib/db/connection";
import { listEnvelopeOrganizationForUser } from "@/lib/envelope-organization";
import {
  listAllEnvelopesForAdmin,
  listEnvelopesForUser,
  listTeamEnvelopesForUser,
  type DashboardEnvelopePage,
} from "@/lib/envelopes";
import {
  dashboardInitialState,
  dashboardPageHref,
  parseDashboardFilter,
} from "@/lib/dashboard-filter";
import { dashboardOrganizationFiltersSchema } from "@/lib/schemas/envelope";
import { listTeamsForUser } from "@/lib/teams";

/** Envelopes on one page of the dashboard. */
const DASHBOARD_PAGE_SIZE = 48;

type DashboardPageProps = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function firstValue(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : value) ?? "";
}

export default async function DashboardPage({
  searchParams,
}: DashboardPageProps) {
  const session = await getAuthSession();
  const database = getDb();
  const params = await searchParams;
  const requestedView = parseDashboardView(firstValue(params.view));
  const filter = parseDashboardFilter(firstValue(params.filter));
  const organizationFilters = dashboardOrganizationFiltersSchema.parse({
    folderId: firstValue(params.folder),
    tagId: firstValue(params.tag),
  });
  const search = firstValue(params.q).trim().slice(0, 160);
  const requestedPage = Number.parseInt(firstValue(params.page), 10);
  const page =
    Number.isSafeInteger(requestedPage) && requestedPage > 1
      ? requestedPage
      : 1;
  let result: DashboardEnvelopePage | undefined;
  let organizationChoices: Awaited<
    ReturnType<typeof listEnvelopeOrganizationForUser>
  > = { folders: [], tags: [] };
  let initialState: DashboardShellState = "error";
  // Whose envelopes can be shown: one's own, one's teams' too when one is
  // on a team, and every sent one for an administrator.
  let views: DashboardView[] = ["mine"];
  let view: DashboardView = "mine";

  try {
    if (session) {
      const [isAdmin, teams] = await Promise.all([
        isAdminUser(session.user.id, database),
        listTeamsForUser(session.user.id, database),
      ]);

      views = [
        "mine",
        ...(teams.length > 0 ? (["team"] as const) : []),
        ...(isAdmin ? (["all"] as const) : []),
      ];
      view = views.includes(requestedView) ? requestedView : "mine";
    }

    const filters = {
      dashboardFilter: filter,
      limit: DASHBOARD_PAGE_SIZE,
      page,
      ...organizationFilters,
      ...(search ? { search } : {}),
    };

    if (session) {
      const list =
        view === "all"
          ? listAllEnvelopesForAdmin
          : view === "team"
            ? listTeamEnvelopesForUser
            : listEnvelopesForUser;
      [result, organizationChoices] = await Promise.all([
        list(session.user.id, filters, database),
        listEnvelopeOrganizationForUser(session.user.id, database),
      ]);
    } else {
      result = { envelopes: [], hasMore: false, hasAnyInScope: false };
    }
    initialState = dashboardInitialState({
      envelopeCount: result.envelopes.length,
      filter,
      hasAnyInScope: result.hasAnyInScope,
      page,
      search,
      ...organizationFilters,
    });
  } catch {
    initialState = "error";
  }

  const urlFilters = { search, view, filter, ...organizationFilters };

  return (
    <DashboardShell
      // A new search, filter, view, or page starts with the submitted search.
      key={JSON.stringify([urlFilters, page])}
      filter={filter}
      envelopes={result?.envelopes}
      initialSearch={search}
      initialState={initialState}
      {...organizationChoices}
      {...organizationFilters}
      pagination={{
        newerHref:
          page > 1
            ? dashboardPageHref({ ...urlFilters, page: page - 1 })
            : undefined,
        olderHref: result?.hasMore
          ? dashboardPageHref({ ...urlFilters, page: page + 1 })
          : undefined,
      }}
      view={views.length > 1 ? view : undefined}
      views={views}
    />
  );
}
