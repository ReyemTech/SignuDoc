"use client";

import { PlusIcon } from "lucide-react";
import { useState, type ChangeEvent } from "react";

import { dashboardFilterHref } from "@/lib/dashboard-filter";
import type { DashboardEnvelopeFilter } from "@/lib/schemas/envelope";
import type { DashboardEnvelopeListItem } from "@/lib/envelopes";
import {
  DashboardDocumentsHeader,
  DashboardDocumentsPanel,
  type DashboardPagination,
  type DashboardShellState,
  type DashboardView,
} from "@/components/dashboard/dashboard-documents-surface";
import { DocumentThumbnail } from "@/components/shared/document-thumbnail";
import { ShellButton } from "@/components/shared/form-shell";

type DashboardShellProps = {
  envelopes?: readonly DashboardEnvelopeListItem[];
  filter: DashboardEnvelopeFilter;
  /** The search the page was loaded with, run on the server. */
  initialSearch?: string;
  initialState?: DashboardShellState;
  pagination?: DashboardPagination;
  /** Whose envelopes are listed, when there is a choice. */
  view?: DashboardView;
  /** The views this person can choose from. */
  views?: readonly DashboardView[];
};

export function DashboardShell({
  envelopes = [],
  filter,
  initialSearch = "",
  initialState = "default",
  pagination,
  view,
  views,
}: DashboardShellProps) {
  const [searchValue, setSearchValue] = useState(initialSearch);
  const isError = initialState === "error";

  function handleSearchChange(event: ChangeEvent<HTMLInputElement>) {
    setSearchValue(event.target.value);
  }

  function handleFilterChange(filter: DashboardEnvelopeFilter) {
    window.location.assign(
      dashboardFilterHref({
        filter,
        search: searchValue,
        view: view ?? "mine",
      }),
    );
  }

  function handleResetFilters() {
    window.location.assign(
      dashboardFilterHref({ filter: "all", search: "", view: view ?? "mine" }),
    );
  }

  function handleRetry() {
    window.location.reload();
  }

  return (
    <div className="space-y-5">
      <DashboardDocumentsHeader view={view} views={views} />

      {initialState === "empty" ? (
        view === "all" ? (
          <EmptyInstallState />
        ) : (
          <EmptyDashboardState />
        )
      ) : (
        <DashboardDocumentsPanel
          envelopes={envelopes}
          filter={filter}
          initialState={initialState}
          isError={isError}
          onFilterChange={handleFilterChange}
          onReset={handleResetFilters}
          onRetry={handleRetry}
          onSearchChange={handleSearchChange}
          pagination={pagination}
          searchValue={searchValue}
          view={view}
        />
      )}
    </div>
  );
}

function EmptyInstallState() {
  return (
    <section
      className="panel px-6 py-14 text-center sm:py-20"
      data-animate="enter"
      data-animate-delay="1"
    >
      <h2 className="text-2xl font-extrabold tracking-[-0.03em] text-(--fg)">
        No envelopes yet
      </h2>
      <p className="mt-2 text-[0.9375rem] leading-6 text-(--secondary)">
        Nobody in your organization has started an envelope.
      </p>
    </section>
  );
}

function EmptyDashboardState() {
  return (
    <section
      className="panel px-6 py-14 sm:py-20"
      data-animate="enter"
      data-animate-delay="1"
    >
      <div className="mx-auto flex max-w-md flex-col items-center gap-5 text-center">
        <span className="flex h-28 items-center justify-center">
          <DocumentThumbnail title="" />
        </span>
        <div className="space-y-2">
          <h2 className="text-2xl font-extrabold tracking-[-0.03em] text-(--fg)">
            No documents yet
          </h2>
          <p className="text-[0.9375rem] leading-6 text-(--secondary)">
            Upload a PDF and send it for signatures in minutes.
          </p>
        </div>
        <ShellButton href="/envelopes/new">
          <PlusIcon
            aria-hidden="true"
            className="size-[1.125rem]"
            strokeWidth={2.4}
          />
          New envelope
        </ShellButton>
      </div>
    </section>
  );
}
