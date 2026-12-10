"use client";

import { PlusIcon } from "lucide-react";
import { useOptimistic, useRef, useState, type ChangeEvent } from "react";

import { dashboardFilterHref } from "@/lib/dashboard-filter";
import {
  EnvelopeOrganizationDialog,
  updateOrganizationLabels,
} from "@/components/dashboard/envelope-organization-dialog";
import type {
  PersonalEnvelopeFolder,
  PersonalEnvelopeTag,
} from "@/lib/envelope-organization";
import type {
  DashboardEnvelopeFilter,
  EnvelopeListFilters,
} from "@/lib/schemas/envelope";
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
import { Button } from "@/components/ui/button";

type OrganizationFilters = Pick<EnvelopeListFilters, "folderId" | "tagId">;
type VisibleEnvelopeUpdate =
  | {
      type: "assignment";
      assignment: Pick<DashboardEnvelopeListItem, "id" | "organization">;
    }
  | { type: "deleted-label"; kind: "folder" | "tag"; id: string };

type DashboardShellProps = OrganizationFilters & {
  folders?: readonly PersonalEnvelopeFolder[];
  tags?: readonly PersonalEnvelopeTag[];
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
  folderId,
  folders = [],
  initialSearch = "",
  initialState = "default",
  pagination,
  tagId,
  tags = [],
  view,
  views,
}: DashboardShellProps) {
  const [searchValue, setSearchValue] = useState(initialSearch);
  const [organizationTarget, setOrganizationTarget] = useState<
    DashboardEnvelopeListItem | "manage" | null
  >(null);
  const manageOrganizationButtonRef = useRef<HTMLButtonElement>(null);
  const [visibleEnvelopes, applySavedOrganization] = useOptimistic(
    envelopes,
    (current, update: VisibleEnvelopeUpdate) => {
      if (update.type === "assignment") {
        const { id, organization } = update.assignment;
        return current.map((item) =>
          item.id === id ? { ...item, organization } : item,
        );
      }

      return current.map((item) => {
        if (update.kind === "folder") {
          return item.organization.folder?.id === update.id
            ? { ...item, organization: { ...item.organization, folder: null } }
            : item;
        }

        if (!item.organization.tags.some((tag) => tag.id === update.id)) {
          return item;
        }

        return {
          ...item,
          organization: {
            ...item.organization,
            tags: item.organization.tags.filter((tag) => tag.id !== update.id),
          },
        };
      });
    },
  );
  const [visibleLabels, applySavedLabel] = useOptimistic(
    { folder: folders, tag: tags },
    updateOrganizationLabels,
  );
  const isError = initialState === "error";
  const manageOrganizationAction = (
    <Button
      aria-haspopup="dialog"
      onClick={() => setOrganizationTarget("manage")}
      ref={manageOrganizationButtonRef}
      type="button"
      variant="ghost"
    >
      Manage folders and tags
    </Button>
  );
  const filters = {
    filter,
    folderId,
    search: searchValue,
    tagId,
    view: view ?? "mine",
  } satisfies Parameters<typeof dashboardFilterHref>[0];

  function navigateFilters(next: Partial<typeof filters>) {
    window.location.assign(dashboardFilterHref({ ...filters, ...next }));
  }

  function handleSearchChange(event: ChangeEvent<HTMLInputElement>) {
    setSearchValue(event.target.value);
  }

  function handleResetFilters() {
    navigateFilters({
      filter: "all",
      folderId: undefined,
      search: "",
      tagId: undefined,
    });
  }

  function handleRetry() {
    window.location.reload();
  }

  function getAssignmentReturnFocus({
    folder,
    tags,
  }: DashboardEnvelopeListItem["organization"]) {
    const leavesFolder = folderId && folderId !== (folder?.id ?? "unfiled");
    const leavesTag = tagId && !tags.some((tag) => tag.id === tagId);
    return leavesFolder || leavesTag
      ? manageOrganizationButtonRef.current
      : null;
  }

  return (
    <div className="space-y-5">
      <DashboardDocumentsHeader view={view} views={views} />

      {initialState === "empty" &&
      (visibleLabels.folder.length > 0 || visibleLabels.tag.length > 0)
        ? manageOrganizationAction
        : null}

      {initialState === "empty" ? (
        view === "all" ? (
          <EmptyInstallState />
        ) : (
          <EmptyDashboardState />
        )
      ) : (
        <DashboardDocumentsPanel
          envelopes={visibleEnvelopes}
          filter={filter}
          folderId={folderId}
          folders={visibleLabels.folder}
          initialState={initialState}
          isError={isError}
          manageOrganizationAction={manageOrganizationAction}
          onFilterChange={(nextFilter) =>
            navigateFilters({ filter: nextFilter })
          }
          onFolderChange={(nextFolder) =>
            navigateFilters({ folderId: nextFolder })
          }
          onOrganize={setOrganizationTarget}
          onReset={handleResetFilters}
          onRetry={handleRetry}
          onSearchChange={handleSearchChange}
          onTagChange={(nextTag) => navigateFilters({ tagId: nextTag })}
          pagination={pagination}
          searchValue={searchValue}
          tagId={tagId}
          tags={visibleLabels.tag}
          view={view}
        />
      )}
      {organizationTarget ? (
        <EnvelopeOrganizationDialog
          envelope={
            organizationTarget === "manage" ? undefined : organizationTarget
          }
          getAssignmentReturnFocus={getAssignmentReturnFocus}
          labels={visibleLabels}
          onAssignmentSaved={(assignment) =>
            applySavedOrganization({ type: "assignment", assignment })
          }
          onClose={() => setOrganizationTarget(null)}
          onLabelSaved={(change) => {
            applySavedLabel(change);
            if (change.label === null) {
              applySavedOrganization({
                type: "deleted-label",
                kind: change.kind,
                id: change.id,
              });
            }
          }}
        />
      ) : null}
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
