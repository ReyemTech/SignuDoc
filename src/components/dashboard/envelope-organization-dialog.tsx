"use client";

import { useRouter } from "next/navigation";
import {
  startTransition,
  useId,
  useRef,
  useState,
  type FormEvent,
} from "react";

import { ShellButton } from "@/components/shared/form-shell";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  restoreDialogReturnFocus,
  type FocusableElement,
} from "@/lib/dialog-focus";
import type {
  PersonalEnvelopeFolder,
  PersonalEnvelopeTag,
} from "@/lib/envelope-organization";
import type { DashboardEnvelopeListItem } from "@/lib/envelopes";

type Kind = "folder" | "tag";
type Label = PersonalEnvelopeFolder | PersonalEnvelopeTag;
type LabelEdit = { kind: Kind } & (
  | { action: "Create"; label?: never }
  | { action: "Rename" | "Delete"; label: Label }
);

type SavedAssignment = Pick<DashboardEnvelopeListItem, "id" | "organization">;
type OrganizationLabels = Record<Kind, readonly Label[]>;
type LabelChange = { kind: Kind; id: string; label: Label | null };

type EnvelopeOrganizationDialogProps = {
  envelope?: DashboardEnvelopeListItem;
  getAssignmentReturnFocus: (
    organization: SavedAssignment["organization"],
  ) => FocusableElement | null;
  labels: OrganizationLabels;
  onAssignmentSaved: (assignment: SavedAssignment) => void;
  onClose: () => void;
  onLabelSaved: (change: LabelChange) => void;
};

export function updateOrganizationLabels(
  current: OrganizationLabels,
  { kind, id, label }: LabelChange,
): OrganizationLabels {
  const remaining = current[kind].filter((item) => item.id !== id);
  return {
    ...current,
    [kind]: label
      ? [...remaining, label].sort((a, b) => a.name.localeCompare(b.name))
      : remaining,
  };
}

const labelsEndpoint = "/api/envelope-organization";
const maxAssignedTags = 20;
const fallbackError = "Unable to save your changes. Please try again.";

async function sendChange(
  url: string,
  method: "POST" | "PATCH" | "DELETE",
  data?: object,
) {
  const response = await fetch(url, {
    method,
    ...(data && {
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    }),
  });
  if (!response.ok) {
    const payload = (await response.json().catch(() => null)) as {
      error?: string;
    } | null;
    throw new Error(payload?.error ?? fallbackError);
  }
  return response;
}

export function EnvelopeOrganizationDialog({
  envelope,
  getAssignmentReturnFocus,
  labels: initialLabels,
  onAssignmentSaved,
  onClose,
  onLabelSaved,
}: EnvelopeOrganizationDialogProps) {
  const router = useRouter();
  const assignmentFormId = useId();
  const deletedFilters = useRef<Partial<Record<Kind, string>>>({});
  const savedAssignment = useRef<SavedAssignment | undefined>(undefined);
  const [labels, setLabels] = useState(initialLabels);
  const [folderId, setFolderId] = useState(
    envelope?.organization.folder?.id ?? "",
  );
  const [tagIds, setTagIds] = useState(
    () => envelope?.organization.tags.map((tag) => tag.id) ?? [],
  );
  const [edit, setEdit] = useState<LabelEdit | null>(null);
  const [name, setName] = useState("");
  const [isSaving, setIsSaving] = useState(false);
  const [errorMessage, setErrorMessage] = useState("");

  function startEdit(next: LabelEdit | null) {
    setEdit(next);
    setName(next?.label?.name ?? "");
    setErrorMessage("");
  }

  function closeDialog(assignment?: SavedAssignment) {
    const url = new URL(window.location.href);
    const previousSearch = url.search;
    for (const kind of ["folder", "tag"] as const) {
      const deletedId = deletedFilters.current[kind];
      if (
        deletedId &&
        url.searchParams.get(kind)?.toLowerCase() === deletedId
      ) {
        url.searchParams.delete(kind);
      }
    }

    savedAssignment.current = assignment;
    onClose();

    const filterChanged = url.search !== previousSearch;
    if (!filterChanged && !assignment) return;

    startTransition(() => {
      // Use the acknowledged assignment until the dashboard refresh commits.
      if (assignment) onAssignmentSaved(assignment);

      if (filterChanged) {
        url.searchParams.delete("page");
        router.replace(`/dashboard${url.search}${url.hash}`, { scroll: false });
      } else {
        router.refresh();
      }
    });
  }

  async function save(change: () => Promise<void>) {
    if (isSaving) return;
    setIsSaving(true);
    setErrorMessage("");
    try {
      await change();
    } catch (error) {
      setErrorMessage(error instanceof Error ? error.message : fallbackError);
    } finally {
      setIsSaving(false);
    }
  }

  function saveAssignment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!envelope) return;
    void save(async () => {
      await sendChange(
        `/api/envelopes/${encodeURIComponent(envelope.id)}/organization`,
        "PATCH",
        { folderId: folderId || null, tagIds },
      );
      closeDialog({
        id: envelope.id,
        organization: {
          folder:
            labels.folder.find((folder) => folder.id === folderId) ?? null,
          tags: labels.tag.filter((tag) => tagIds.includes(tag.id)),
        },
      });
    });
  }

  function saveLabel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!edit) return;
    const { action, kind, label } = edit;

    void save(async () => {
      const endpoint = label
        ? `${labelsEndpoint}/${kind}/${label.id}`
        : labelsEndpoint;
      let change: LabelChange;
      if (action === "Delete") {
        await sendChange(endpoint, "DELETE");
        change = { kind, id: label.id, label: null };

        // Changing the filter remounts the dashboard, so defer it until the
        // dialog closes and the viewer has finished editing their labels.
        const currentFilter = new URLSearchParams(window.location.search).get(
          kind,
        );
        if (currentFilter?.toLowerCase() === label.id) {
          deletedFilters.current[kind] = label.id;
        }

        if (kind === "folder" && folderId === label.id) setFolderId("");
        if (kind === "tag")
          setTagIds((current) => current.filter((id) => id !== label.id));
      } else {
        const response =
          action === "Create"
            ? await sendChange(endpoint, "POST", { kind, name })
            : await sendChange(endpoint, "PATCH", { name });
        const saved = (await response.json()) as Label;
        change = { kind, id: saved.id, label: saved };
      }

      setLabels((current) => updateOrganizationLabels(current, change));
      startEdit(null);

      startTransition(() => {
        onLabelSaved(change);
        router.refresh();
      });
    });
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !isSaving) closeDialog();
      }}
    >
      <DialogContent
        className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-xl"
        onCloseAutoFocus={(event) => {
          // The refresh may remove the opener after the dialog closes.
          if (savedAssignment.current) {
            restoreDialogReturnFocus(
              getAssignmentReturnFocus(savedAssignment.current.organization),
              event,
            );
          }
        }}
        showCloseButton={false}
      >
        <DialogHeader>
          <DialogTitle>
            {envelope ? "Organize envelope" : "Manage folders and tags"}
          </DialogTitle>
          <DialogDescription>
            Folders and tags are visible only to you.
          </DialogDescription>
        </DialogHeader>

        {envelope ? (
          <form
            className="space-y-4"
            id={assignmentFormId}
            onSubmit={saveAssignment}
          >
            <p className="font-semibold text-(--fg)">{envelope.title}</p>
            <fieldset
              className="space-y-4"
              disabled={isSaving || edit !== null}
            >
              <label className="grid gap-1.5 font-semibold">
                Folder
                <select
                  className="field-input"
                  onChange={(event) => setFolderId(event.target.value)}
                  value={folderId}
                >
                  <option value="">Unfiled</option>
                  {labels.folder.map((folder) => (
                    <option key={folder.id} value={folder.id}>
                      {folder.name}
                    </option>
                  ))}
                </select>
              </label>
              <fieldset className="grid gap-2">
                <legend className="mb-2 font-semibold">Tags</legend>
                {labels.tag.length === 0 ? (
                  <p className="text-(--secondary)">No tags yet.</p>
                ) : null}
                <div className="grid max-h-40 gap-2 overflow-y-auto">
                  {labels.tag.map((tag) => {
                    const selected = tagIds.includes(tag.id);
                    return (
                      <label className="flex items-center gap-2" key={tag.id}>
                        <input
                          checked={selected}
                          disabled={
                            !selected && tagIds.length >= maxAssignedTags
                          }
                          onChange={(event) => {
                            const checked = event.target.checked;
                            setTagIds((current) =>
                              checked
                                ? [...current, tag.id]
                                : current.filter((id) => id !== tag.id),
                            );
                          }}
                          type="checkbox"
                        />
                        <span>{tag.name}</span>
                      </label>
                    );
                  })}
                </div>
                {tagIds.length >= maxAssignedTags ? (
                  <p className="text-(--secondary)">
                    An envelope can have up to 20 tags.
                  </p>
                ) : null}
              </fieldset>
            </fieldset>
          </form>
        ) : null}

        <fieldset className="grid gap-3" disabled={isSaving || edit !== null}>
          {envelope ? (
            <legend className="mb-2 font-semibold">Manage labels</legend>
          ) : null}
          <div className="flex flex-wrap gap-2">
            {(["folder", "tag"] as const).map((kind) => (
              <Button
                key={kind}
                onClick={() => startEdit({ action: "Create", kind })}
                type="button"
                variant="outline"
              >
                New {kind}
              </Button>
            ))}
          </div>
          {(["folder", "tag"] as const).map((kind) =>
            labels[kind].length > 0 ? (
              <details key={kind} open={!envelope || undefined}>
                <summary className="cursor-pointer font-semibold">
                  {kind === "folder" ? "Folders" : "Tags"}
                </summary>
                <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto">
                  {labels[kind].map((label) => (
                    <li
                      className="flex flex-wrap items-center gap-2"
                      key={label.id}
                    >
                      <span className="min-w-0 flex-1">{label.name}</span>
                      <Button
                        aria-label={`Rename ${label.name}`}
                        onClick={() =>
                          startEdit({ action: "Rename", kind, label })
                        }
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        Rename
                      </Button>
                      <Button
                        aria-label={`Delete ${label.name}`}
                        onClick={() =>
                          startEdit({ action: "Delete", kind, label })
                        }
                        size="sm"
                        type="button"
                        variant="ghost"
                      >
                        Delete
                      </Button>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null,
          )}
        </fieldset>

        {edit ? (
          <form
            className="well space-y-3 p-4"
            key={edit.kind}
            onSubmit={saveLabel}
          >
            {edit.action === "Delete" ? (
              <p>Delete {edit.label.name} and remove it from your envelopes?</p>
            ) : (
              <label className="grid gap-1.5 font-semibold">
                Name
                <input
                  autoFocus
                  className="field-input"
                  disabled={isSaving}
                  onChange={(event) => setName(event.target.value)}
                  required
                  type="text"
                  value={name}
                />
              </label>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                disabled={isSaving}
                onClick={() => startEdit(null)}
                type="button"
                variant="ghost"
              >
                Cancel
              </Button>
              <Button
                disabled={
                  isSaving || (edit.action !== "Delete" && !name.trim())
                }
                type="submit"
                variant={edit.action === "Delete" ? "destructive" : "default"}
              >
                {edit.action} {edit.kind}
              </Button>
            </div>
          </form>
        ) : null}

        {errorMessage ? (
          <p className="notice notice-danger" role="alert">
            {errorMessage}
          </p>
        ) : null}

        <DialogFooter>
          <ShellButton
            disabled={isSaving}
            onClick={() => closeDialog()}
            variant="secondary"
          >
            {envelope ? "Cancel" : "Close"}
          </ShellButton>
          {envelope ? (
            <Button
              disabled={isSaving || edit !== null}
              form={assignmentFormId}
              type="submit"
            >
              Save organization
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
