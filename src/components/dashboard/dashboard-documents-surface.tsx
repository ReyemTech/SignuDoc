import { PlusIcon, SearchIcon } from "lucide-react";
import Link from "next/link";
import type { ChangeEventHandler, ReactNode } from "react";

import { cn } from "@/lib/cn";
import type {
  DashboardEnvelopeFilter,
  EnvelopeListFilters,
} from "@/lib/schemas/envelope";
import type {
  PersonalEnvelopeFolder,
  PersonalEnvelopeTag,
} from "@/lib/envelope-organization";
import { Button } from "@/components/ui/button";
import type { DashboardEnvelopeListItem } from "@/lib/envelopes";
import {
  DocumentThumbnail,
  SampleDocumentPage,
} from "@/components/shared/document-thumbnail";
import { ShellButton, StaticShellButton } from "@/components/shared/form-shell";
import { PageHeader } from "@/components/shared/page-header";

export type DashboardShellState =
  "archive-empty" | "default" | "empty" | "error";

/**
 * Whose envelopes the dashboard lists: one's own, one's teams' too, or, for
 * an administrator, everyone's.
 */
export type DashboardView = "all" | "mine" | "team";

const dashboardViews: readonly DashboardView[] = ["mine", "team", "all"];

const viewLabels: Record<DashboardView, string> = {
  all: "Everyone's",
  mine: "Mine",
  team: "My team",
};

/** The view named in the address, or one's own envelopes. */
export function parseDashboardView(value: string): DashboardView {
  return dashboardViews.find((view) => view === value) ?? "mine";
}

/** The dashboard's address for one view. */
export function dashboardViewHref(view: DashboardView): string {
  return view === "mine" ? "/dashboard" : `/dashboard?view=${view}`;
}

/** Links to the pages before and after this one, when there are any. */
export type DashboardPagination = {
  newerHref?: string;
  olderHref?: string;
};

/** Labels retained for the static landing preview. */
export type DashboardFilter =
  "All" | "Draft" | "Sent" | "Completed" | "Declined" | "Voided";

type EnvelopeStatus = "draft" | "sent" | "completed" | "declined" | "voided";

export const filterOptions: readonly {
  value: DashboardEnvelopeFilter;
  label: string;
}[] = [
  { value: "all", label: "All" },
  { value: "draft", label: "Draft" },
  { value: "sent", label: "Sent" },
  { value: "completed", label: "Completed" },
  { value: "declined", label: "Declined" },
  { value: "voided", label: "Voided" },
  { value: "scheduled-deletion", label: "Scheduled for deletion" },
];

const documentsDescription =
  "Track drafts, sent envelopes, and completed agreements in one place.";

const statusLabelMap: Record<EnvelopeStatus, string> = {
  completed: "Completed",
  declined: "Declined",
  draft: "Draft",
  sent: "Sent",
  voided: "Voided",
};

const statusPillClasses: Record<EnvelopeStatus, string> = {
  completed: "pill-success",
  declined: "pill-danger",
  draft: "pill-neutral",
  sent: "pill-accent",
  voided: "pill-neutral",
};

type DashboardDocumentsHeaderProps = {
  interactive?: boolean;
  /** Shown when there is more than one view to choose from. */
  view?: DashboardView;
  /** The views this person can choose from. */
  views?: readonly DashboardView[];
};

type DashboardDocumentsPanelProps = Pick<
  EnvelopeListFilters,
  "folderId" | "tagId"
> & {
  envelopes: readonly DashboardEnvelopeListItem[];
  /** Static landing preview compatibility; the dashboard uses envelopes directly. */
  filteredEnvelopes?: readonly DashboardEnvelopeListItem[];
  filter?: DashboardEnvelopeFilter;
  folders?: readonly PersonalEnvelopeFolder[];
  initialState?: DashboardShellState;
  interactive?: boolean;
  isError?: boolean;
  manageOrganizationAction?: ReactNode;
  onFilterChange?: (filter: DashboardEnvelopeFilter) => void;
  onFolderChange?: (folderId: EnvelopeListFilters["folderId"]) => void;
  onOrganize?: (envelope: DashboardEnvelopeListItem) => void;
  onReset?: () => void;
  onRetry?: () => void;
  onSearchChange?: ChangeEventHandler<HTMLInputElement>;
  onTagChange?: (tagId: EnvelopeListFilters["tagId"]) => void;
  pagination?: DashboardPagination;
  searchValue: string;
  selectedFilter?: DashboardFilter;
  tags?: readonly PersonalEnvelopeTag[];
  view?: DashboardView;
};

type EnvelopeGridProps = {
  envelopes: readonly DashboardEnvelopeListItem[];
  interactive: boolean;
  onOrganize?: DashboardDocumentsPanelProps["onOrganize"];
};

type NoResultsStateProps = {
  interactive: boolean;
  onReset?: () => void;
  searching: boolean;
};

type ErrorBannerProps = {
  interactive: boolean;
  onRetry?: () => void;
};

export function DashboardDocumentsHeader({
  interactive = true,
  view,
  views = [],
}: DashboardDocumentsHeaderProps) {
  const label = (
    <>
      <PlusIcon
        aria-hidden="true"
        className="size-[1.125rem]"
        strokeWidth={2.4}
      />
      New envelope
    </>
  );

  return (
    <>
      <PageHeader
        action={
          interactive ? (
            <ShellButton href="/envelopes/new">{label}</ShellButton>
          ) : (
            <StaticShellButton>{label}</StaticShellButton>
          )
        }
        description={
          view === "all"
            ? "Every envelope in your organization, whoever sent it."
            : view === "team"
              ? "Your envelopes, and the ones your teammates have sent."
              : documentsDescription
        }
        title={
          view === "all"
            ? "All envelopes"
            : view === "team"
              ? "Team envelopes"
              : "Documents"
        }
      />
      {view && interactive && views.length > 1 ? (
        <nav aria-label="Whose envelopes" className="segmented self-start">
          {views.map((option) => (
            <Link
              aria-current={view === option ? "page" : undefined}
              className="segmented-item"
              data-active={view === option}
              href={dashboardViewHref(option)}
              key={option}
            >
              {viewLabels[option]}
            </Link>
          ))}
        </nav>
      ) : null}
    </>
  );
}

export function DashboardDocumentsPanel({
  envelopes,
  filteredEnvelopes,
  filter = "all",
  folderId,
  folders = [],
  initialState = "default",
  interactive = true,
  isError = false,
  manageOrganizationAction,
  onFilterChange,
  onFolderChange,
  onOrganize,
  onReset,
  onRetry,
  onSearchChange,
  onTagChange,
  pagination,
  searchValue,
  selectedFilter,
  tagId,
  tags = [],
  view,
}: DashboardDocumentsPanelProps) {
  const visibleEnvelopes = interactive
    ? envelopes
    : (filteredEnvelopes ?? envelopes);
  const hasSeededEnvelopes = envelopes.length > 0;
  const selectedValue = interactive
    ? filter
    : (selectedFilter?.toLowerCase() ?? filter);

  return (
    <section className="space-y-4" data-animate="enter" data-animate-delay="1">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between">
        <div
          aria-label="Filter documents"
          className="segmented self-start"
          role="group"
        >
          {filterOptions
            .filter(
              (option) => interactive || option.value !== "scheduled-deletion",
            )
            .map((option) => {
              const isActive = option.value === selectedValue;

              if (!interactive) {
                return (
                  <span
                    className="segmented-item"
                    data-active={isActive}
                    key={option.value}
                  >
                    {option.label}
                  </span>
                );
              }

              return (
                <button
                  aria-pressed={isActive}
                  className="segmented-item"
                  key={option.value}
                  onClick={() => onFilterChange?.(option.value)}
                  type="button"
                >
                  {option.label}
                </button>
              );
            })}
        </div>

        {/* Enter submits a search across every envelope in this filter. */}
        <SearchForm interactive={interactive}>
          {interactive && filter !== "all" ? (
            <input name="filter" type="hidden" value={filter} />
          ) : null}
          {interactive && folderId ? (
            <input name="folder" type="hidden" value={folderId} />
          ) : null}
          {interactive && tagId ? (
            <input name="tag" type="hidden" value={tagId} />
          ) : null}
          {view && view !== "mine" ? (
            <input name="view" type="hidden" value={view} />
          ) : null}
          <label className="flex min-h-[2.625rem] w-full items-center gap-2.5 rounded-xl bg-white px-3.5 text-(--tertiary) transition focus-within:ring-3 focus-within:ring-ring/50">
            <SearchIcon aria-hidden="true" className="size-4 shrink-0" />
            <input
              aria-label="Search by title or email..."
              className="min-w-0 flex-1 bg-transparent py-2 text-sm text-(--fg) outline-none placeholder:text-(--placeholder)"
              name="q"
              onChange={interactive ? onSearchChange : undefined}
              placeholder="Search by title or email..."
              readOnly={!interactive}
              tabIndex={interactive ? undefined : -1}
              type="search"
              value={searchValue}
            />
          </label>
        </SearchForm>
      </div>

      {interactive && !isError ? (
        <div className="flex flex-wrap items-end gap-3">
          <label className="grid min-w-36 max-w-full gap-1 text-xs font-semibold text-(--secondary)">
            Folder
            <select
              className="field-input"
              onChange={(event) =>
                onFolderChange?.(event.target.value || undefined)
              }
              value={folderId ?? ""}
            >
              <option value="">All folders</option>
              <option value="unfiled">Unfiled</option>
              {folderId &&
              folderId !== "unfiled" &&
              !folders.some((folder) => folder.id === folderId) ? (
                <option disabled value={folderId}>
                  Unavailable folder
                </option>
              ) : null}
              {folders.map((folder) => (
                <option key={folder.id} value={folder.id}>
                  {folder.name}
                </option>
              ))}
            </select>
          </label>
          <label className="grid min-w-36 max-w-full gap-1 text-xs font-semibold text-(--secondary)">
            Tag
            <select
              className="field-input"
              onChange={(event) =>
                onTagChange?.(event.target.value || undefined)
              }
              value={tagId ?? ""}
            >
              <option value="">All tags</option>
              {tagId && !tags.some((tag) => tag.id === tagId) ? (
                <option disabled value={tagId}>
                  Unavailable tag
                </option>
              ) : null}
              {tags.map((tag) => (
                <option key={tag.id} value={tag.id}>
                  {tag.name}
                </option>
              ))}
            </select>
          </label>
          {manageOrganizationAction}
        </div>
      ) : null}

      {isError ? (
        <ErrorBanner interactive={interactive} onRetry={onRetry} />
      ) : null}

      {visibleEnvelopes.length > 0 ? (
        <EnvelopeGrid
          envelopes={visibleEnvelopes}
          interactive={interactive}
          onOrganize={onOrganize}
        />
      ) : initialState === "archive-empty" ? (
        <ArchiveEmptyState />
      ) : !isError &&
        (interactive ||
          hasSeededEnvelopes ||
          searchValue ||
          pagination?.newerHref) ? (
        <NoResultsState
          interactive={interactive}
          onReset={onReset}
          searching={Boolean(searchValue)}
        />
      ) : null}

      {!isError && (hasSeededEnvelopes || pagination?.newerHref) ? (
        <div className="flex flex-wrap items-center justify-between gap-3 px-1">
          <p className="text-[0.8125rem] text-(--tertiary)">
            Showing {visibleEnvelopes.length} of {envelopes.length} envelopes
            {pagination?.newerHref || pagination?.olderHref
              ? " on this page"
              : ""}
          </p>
          {interactive && (pagination?.newerHref || pagination?.olderHref) ? (
            <nav aria-label="Pages" className="flex items-center gap-2">
              {pagination.newerHref ? (
                <ShellButton href={pagination.newerHref} variant="secondary">
                  Newer
                </ShellButton>
              ) : null}
              {pagination.olderHref ? (
                <ShellButton href={pagination.olderHref} variant="secondary">
                  Older
                </ShellButton>
              ) : null}
            </nav>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

/** A real form on the dashboard; in the landing page's picture, a box. */
function SearchForm({
  children,
  interactive,
}: {
  children: ReactNode;
  interactive: boolean;
}) {
  const className = "w-full lg:w-[19rem]";

  if (!interactive) {
    return <div className={className}>{children}</div>;
  }

  return (
    <form action="/dashboard" className={className} method="get" role="search">
      {children}
    </form>
  );
}

function ErrorBanner({ interactive, onRetry }: ErrorBannerProps) {
  return (
    <div
      className="flex flex-col gap-4 rounded-2xl bg-(--danger-soft) px-5 py-4 sm:flex-row sm:items-center sm:justify-between"
      role="alert"
    >
      <p className="text-sm font-semibold text-(--danger)">
        We couldn&apos;t load your documents. Please try again.
      </p>
      {interactive ? (
        <ShellButton onClick={onRetry} variant="secondary">
          Retry
        </ShellButton>
      ) : (
        <StaticShellButton variant="secondary">Retry</StaticShellButton>
      )}
    </div>
  );
}

function EnvelopeGrid({
  envelopes,
  interactive,
  onOrganize,
}: EnvelopeGridProps) {
  return (
    <ul className="grid grid-cols-[repeat(auto-fill,minmax(15rem,1fr))] gap-4">
      {envelopes.map((envelope) => (
        <li className="min-w-0" key={envelope.id}>
          <EnvelopeCard
            envelope={envelope}
            interactive={interactive}
            onOrganize={onOrganize}
          />
        </li>
      ))}
      <li className="min-w-0">
        <UploadCard interactive={interactive} />
      </li>
    </ul>
  );
}

function EnvelopeCard({
  envelope,
  interactive,
  onOrganize,
}: {
  envelope: DashboardEnvelopeListItem;
  interactive: boolean;
  onOrganize?: DashboardDocumentsPanelProps["onOrganize"];
}) {
  const { folder, tags } = envelope.organization;
  const content = (
    <>
      <span className="flex h-52 items-center justify-center rounded-2xl bg-(--surface) p-3.5 transition group-hover:bg-[#f0f0f6]">
        {interactive ? (
          <DocumentThumbnail envelopeId={envelope.id} title={envelope.title} />
        ) : (
          <SampleDocumentPage seed={envelope.id} />
        )}
      </span>

      <span className="block min-w-0 space-y-1 px-1">
        <span
          className={cn(
            "block truncate text-[0.9375rem] font-bold leading-snug",
            envelope.status === "voided" ? "text-(--tertiary)" : "text-(--fg)",
          )}
          role="heading"
          aria-level={2}
        >
          {envelope.title}
        </span>
        {envelope.senderLabel ? (
          <span className="block truncate text-[0.8125rem] text-(--secondary)">
            <span className="sr-only">Sent by </span>
            {envelope.senderLabel}
          </span>
        ) : null}
        <span className="block truncate text-[0.8125rem] text-(--tertiary)">
          {envelope.contextLine}
        </span>
      </span>

      <span className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 px-1 pb-0.5">
        <span
          aria-label={`Status: ${
            envelope.expired ? "Expired" : statusLabelMap[envelope.status]
          }`}
          className={cn(
            "pill",
            envelope.expired
              ? "pill-danger"
              : statusPillClasses[envelope.status],
          )}
        >
          {envelope.statusLabel}
        </span>
        <span className="text-xs text-(--tertiary)">
          <span className="sr-only">Created </span>
          {envelope.createdAtLabel}
        </span>
      </span>

      {folder || tags.length ? (
        <span
          className="flex flex-wrap gap-1.5 px-1"
          role="group"
          aria-label="Your folder and tags"
        >
          {folder ? (
            <span className="pill pill-accent max-w-full truncate">
              {folder.name}
            </span>
          ) : null}
          {tags.map((tag) => (
            <span
              className="pill pill-neutral max-w-full truncate"
              key={tag.id}
            >
              {tag.name}
            </span>
          ))}
        </span>
      ) : null}
    </>
  );
  const className = "panel flex h-full flex-col rounded-[1.25rem] p-3.5";

  if (!interactive) {
    return <div className={cn(className, "group gap-3.5")}>{content}</div>;
  }

  return (
    <div
      className={cn(
        className,
        "gap-2.5 transition hover:-translate-y-0.5 hover:shadow-(--shadow-lift)",
      )}
    >
      <Link
        className="group flex grow flex-col gap-3.5 rounded-2xl"
        href={`/envelopes/${envelope.id}`}
      >
        {content}
      </Link>
      {onOrganize ? (
        <Button
          aria-haspopup="dialog"
          className="self-start"
          onClick={() => onOrganize(envelope)}
          size="sm"
          type="button"
          variant="ghost"
        >
          Organize
        </Button>
      ) : null}
    </div>
  );
}

/** The last tile in the grid: the way to add the next document. */
function UploadCard({ interactive }: { interactive: boolean }) {
  const content = (
    <>
      <span className="inline-flex size-11 items-center justify-center rounded-[0.875rem] bg-(--accent-soft) text-(--accent)">
        <PlusIcon aria-hidden="true" className="size-5" strokeWidth={2.4} />
      </span>
      Upload a PDF
    </>
  );
  const className =
    "flex h-full min-h-[17.5rem] flex-col items-center justify-center gap-2.5 rounded-[1.25rem] border-2 border-dashed border-(--border-strong) text-sm font-bold text-(--secondary)";

  if (!interactive) {
    return <div className={className}>{content}</div>;
  }

  return (
    <Link
      className={cn(
        className,
        "transition hover:border-(--accent) hover:bg-(--accent-softer) hover:text-(--accent-ink)",
      )}
      href="/envelopes/new"
    >
      {content}
    </Link>
  );
}

function NoResultsState({ interactive, onReset, searching }: NoResultsStateProps) {
  return (
    <div className="panel px-6 py-12 text-center">
      <div className="mx-auto max-w-md space-y-3">
        <h2 className="text-xl font-extrabold tracking-[-0.02em] text-(--fg)">
          {searching ? "No documents match your search" : "No envelopes match this filter"}
        </h2>
        <p className="text-sm leading-6 text-(--secondary)">
          Try a different title, signer email, or status filter.
        </p>
        <div className="flex justify-center pt-2">
          {interactive ? (
            <ShellButton onClick={onReset} variant="secondary">
              Reset filters
            </ShellButton>
          ) : (
            <StaticShellButton variant="secondary">
              Reset filters
            </StaticShellButton>
          )}
        </div>
      </div>
    </div>
  );
}

function ArchiveEmptyState() {
  return (
    <div className="panel px-6 py-12 text-center">
      <div className="mx-auto max-w-md space-y-3">
        <h2 className="text-xl font-extrabold tracking-[-0.02em] text-(--fg)">
          No active envelopes
        </h2>
        <p className="text-sm leading-6 text-(--secondary)">
          Your archived envelopes are still available. Select Voided or
          Scheduled for deletion above to find them.
        </p>
      </div>
    </div>
  );
}
