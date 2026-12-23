"use client";

import { useRef, useState, type ChangeEvent } from "react";

import { getSignerPalette } from "@/components/envelopes/signer-palette";
import {
  ChevronLeftIcon,
  ChevronRightIcon,
} from "@/components/layout/nav-items";
import { ShellButton } from "@/components/shared/form-shell";
import { PageHeader } from "@/components/shared/page-header";
import { StatusPanel } from "@/components/shared/status-panel";
import { StepIndicator } from "@/components/shared/step-indicator";
import {
  duplicateRoleNameMessage,
  MAX_TEMPLATE_ROLE_NAME_LENGTH,
} from "@/lib/schemas/template";
import { moveListedSigner, removeListedSigner } from "@/lib/signing-steps";
import type { TemplateRolesData } from "@/lib/template-editing";

// The second step of setting up a template from a PDF: who signs, by role
// ("Client", "Landlord") rather than by name, and in what order. The
// person in each role is named each time the template is used.

const templateSteps = ["Upload", "Signers", "Place fields"];
const genericSubmitError = "Something went wrong. Please try again.";

type ShellRole = {
  /** The saved role's id; none for a role added here. */
  id?: string;
  kind: "approver" | "signer";
  localId: string;
  name: string;
  touched: boolean;
  /** Signs at the same time as the role above. */
  withPrevious: boolean;
};

type TemplateRolesShellProps = {
  initialState?: "error";
  maxSigners: number;
  part11Mode: boolean;
  template?: TemplateRolesData;
};

function buildInitialRoles(template: TemplateRolesData): ShellRole[] {
  return template.roles.map((role, index) => ({
    id: role.id,
    kind: role.kind ?? "signer",
    localId: role.id,
    name: role.name,
    touched: false,
    withPrevious:
      index > 0 &&
      role.step !== undefined &&
      role.step === template.roles[index - 1]?.step,
  }));
}

function computeSteps(roles: readonly ShellRole[], part11Mode: boolean) {
  const steps: number[] = [];

  for (const [index, role] of roles.entries()) {
    const previous = steps[index - 1];

    steps.push(
      previous === undefined
        ? 1
        : role.withPrevious && !part11Mode
          ? previous
          : previous + 1,
    );
  }

  return steps;
}

/** "Signer 3" for a third role, or the next such name no role has. */
function nextRoleName(roles: readonly ShellRole[]): string {
  const taken = new Set(roles.map((role) => role.name.trim().toLowerCase()));
  let number = roles.length + 1;

  while (taken.has(`signer ${String(number)}`)) {
    number += 1;
  }

  return `Signer ${String(number)}`;
}

function describeNameError(
  role: ShellRole,
  roles: readonly ShellRole[],
): string | undefined {
  const name = role.name.trim();

  if (name.length === 0) {
    return "Give this signer a name, such as Client.";
  }

  if (name.length > MAX_TEMPLATE_ROLE_NAME_LENGTH) {
    return `Use ${String(MAX_TEMPLATE_ROLE_NAME_LENGTH)} characters or fewer.`;
  }

  const sameName = roles.filter(
    (other) => other.name.trim().toLowerCase() === name.toLowerCase(),
  );

  return sameName.length > 1 ? duplicateRoleNameMessage : undefined;
}

export function TemplateRolesShell({
  initialState,
  maxSigners,
  part11Mode,
  template,
}: TemplateRolesShellProps) {
  const [roles, setRoles] = useState<ShellRole[]>(() =>
    template ? buildInitialRoles(template) : [],
  );
  const [showAllErrors, setShowAllErrors] = useState(false);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const nextLocalIdRef = useRef(0);

  if (initialState === "error" || !template) {
    return (
      <div className="space-y-5">
        <PageHeader
          description="Step 2 of 3 - Add signers"
          title="New template"
        />
        <StepIndicator current={2} steps={templateSteps} />
        <StatusPanel
          action={{ href: "/templates", label: "Back to templates" }}
          description="We couldn't load this template's signers. Try again in a moment."
          title="Couldn't load the signers"
          tone="error"
        />
      </div>
    );
  }

  const templateId = template.id;
  // The revision this page was opened at, so a save from a page that has
  // fallen behind is refused (src/lib/template-editing.ts).
  const templateRevision = template.fieldsRevision;
  const steps = computeSteps(roles, part11Mode);
  const hasSharedStep = new Set(steps).size < steps.length;
  const errors = roles.map((role) => describeNameError(role, roles));
  const canAddRole = roles.length < maxSigners;
  const canContinue =
    !isSubmitting &&
    roles.length > 0 &&
    errors.every((error) => error === undefined);

  function update(localId: string, patch: Partial<ShellRole>) {
    setSubmissionError(null);
    setRoles((current) =>
      current.map((role) =>
        role.localId === localId ? { ...role, ...patch } : role,
      ),
    );
  }

  function handleAddRole() {
    if (!canAddRole || isSubmitting) {
      return;
    }

    nextLocalIdRef.current += 1;
    setSubmissionError(null);
    setRoles((current) => [
      ...current,
      {
        kind: "signer",
        localId: `new-${String(nextLocalIdRef.current)}`,
        name: nextRoleName(current),
        touched: false,
        withPrevious: false,
      },
    ]);
  }

  function handleRemoveRole(localId: string) {
    if (isSubmitting) {
      return;
    }

    setSubmissionError(null);
    setRoles((current) =>
      current.length === 1
        ? current
        : removeListedSigner(
            current,
            current.findIndex((role) => role.localId === localId),
          ),
    );
  }

  function handleMoveRole(localId: string, direction: "earlier" | "later") {
    if (isSubmitting) {
      return;
    }

    setSubmissionError(null);
    setRoles((current) =>
      moveListedSigner(
        current,
        current.findIndex((role) => role.localId === localId),
        direction,
      ),
    );
  }

  async function handleContinue() {
    setShowAllErrors(true);

    if (!canContinue) {
      return;
    }

    setIsSubmitting(true);
    setSubmissionError(null);

    try {
      const response = await fetch(`/api/templates/${templateId}/roles`, {
        body: JSON.stringify({
          expectedRevision: templateRevision,
          roles: roles.map((role, index) => ({
            id: role.id,
            // Part 11 mode has no approvers, as on an envelope.
            kind: part11Mode ? "signer" : role.kind,
            name: role.name.trim(),
            step: steps[index],
          })),
        }),
        headers: { "content-type": "application/json" },
        method: "PUT",
      });
      const payload = (await response.json().catch(() => null)) as {
        error?: string;
        redirectPath?: string;
      } | null;

      if (!response.ok) {
        setSubmissionError(payload?.error ?? genericSubmitError);
        setIsSubmitting(false);
        return;
      }

      // A full load, so the field editor reads the roles just saved.
      window.location.assign(
        payload?.redirectPath ?? `/templates/${templateId}/prepare`,
      );
    } catch {
      setSubmissionError(genericSubmitError);
      setIsSubmitting(false);
    }
  }

  return (
    <div className="space-y-5">
      <PageHeader
        description="Step 2 of 3 - Add signers"
        title={`New template: ${template.name}`}
      />

      <StepIndicator current={2} steps={templateSteps} />

      <section
        className="panel p-5 sm:p-8"
        data-animate="enter"
        data-animate-delay="2"
      >
        <div className="space-y-5">
          <div className="space-y-1">
            <h2 className="text-lg font-extrabold text-(--fg)">
              Who signs, in this order
            </h2>
            <p className="text-sm leading-6 text-(--secondary)">
              Name each place in the signing order, such as Client or Landlord.
              You say who that is each time you use the template.{" "}
              {part11Mode
                ? "In Part 11 mode each signer signs after the one before."
                : "Signers who sign at the same time are invited together."}
            </p>
          </div>

          {submissionError ? (
            <div className="notice notice-danger" role="alert">
              <p>{submissionError}</p>
            </div>
          ) : null}

          <ol className="space-y-3">
            {roles.map((role, index) => {
              const order = index + 1;
              const palette = getSignerPalette(index);
              const error =
                showAllErrors || role.touched ? errors[index] : undefined;
              const isApprover = role.kind === "approver" && !part11Mode;

              return (
                <li className="well p-4 sm:p-5" key={role.localId}>
                  <div className="flex flex-col gap-4">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="space-y-1.5">
                        <span
                          className="pill"
                          style={{
                            backgroundColor: palette.tint,
                            color: palette.color,
                          }}
                        >
                          <span
                            aria-hidden="true"
                            className="size-2 rounded-full"
                            style={{ backgroundColor: palette.color }}
                          />
                          Signer {order}
                          {isApprover ? " · Approver" : ""}
                          {hasSharedStep
                            ? ` · Step ${String(steps[index])}`
                            : ""}
                        </span>
                        {!part11Mode ? (
                          <label className="flex items-center gap-2 text-[0.8125rem] font-semibold text-(--secondary)">
                            <select
                              aria-label={`Signer ${order} role`}
                              className="field-input min-h-9 py-1"
                              disabled={isSubmitting}
                              onChange={(
                                event: ChangeEvent<HTMLSelectElement>,
                              ) =>
                                update(role.localId, {
                                  kind:
                                    event.target.value === "approver"
                                      ? "approver"
                                      : "signer",
                                })
                              }
                              value={role.kind}
                            >
                              <option value="signer">Signs the document</option>
                              <option value="approver">
                                Approves or rejects it (no fields)
                              </option>
                            </select>
                          </label>
                        ) : null}
                        {index > 0 && !part11Mode ? (
                          <label className="flex items-center gap-2 text-[0.8125rem] font-semibold text-(--secondary)">
                            <input
                              checked={role.withPrevious}
                              className="size-4 shrink-0 cursor-pointer accent-(--accent)"
                              disabled={isSubmitting}
                              onChange={(
                                event: ChangeEvent<HTMLInputElement>,
                              ) =>
                                update(role.localId, {
                                  withPrevious: event.target.checked,
                                })
                              }
                              type="checkbox"
                            />
                            Sign at the same time as Signer {order - 1}
                          </label>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <button
                          aria-label={`Move signer ${order} earlier`}
                          className="btn-quiet"
                          disabled={isSubmitting || index === 0}
                          onClick={() =>
                            handleMoveRole(role.localId, "earlier")
                          }
                          type="button"
                        >
                          <ChevronLeftIcon
                            aria-hidden="true"
                            className="-ml-1 size-4"
                          />
                          Earlier
                        </button>
                        <button
                          aria-label={`Move signer ${order} later`}
                          className="btn-quiet"
                          disabled={isSubmitting || index === roles.length - 1}
                          onClick={() => handleMoveRole(role.localId, "later")}
                          type="button"
                        >
                          Later
                          <ChevronRightIcon
                            aria-hidden="true"
                            className="-mr-1 size-4"
                          />
                        </button>
                        <button
                          aria-label={`Remove signer ${order}`}
                          className="btn-quiet btn-quiet-danger"
                          disabled={isSubmitting || roles.length === 1}
                          onClick={() => handleRemoveRole(role.localId)}
                          type="button"
                        >
                          Remove
                        </button>
                      </div>
                    </div>

                    <label className="grid auto-rows-min gap-1.5 md:max-w-md">
                      <span className="text-[0.8125rem] font-semibold text-(--secondary)">
                        Role
                      </span>
                      <input
                        aria-invalid={error ? true : undefined}
                        aria-label={`Signer ${order} role name`}
                        className="field-input"
                        disabled={isSubmitting}
                        maxLength={MAX_TEMPLATE_ROLE_NAME_LENGTH}
                        onBlur={() => update(role.localId, { touched: true })}
                        onChange={(event: ChangeEvent<HTMLInputElement>) =>
                          update(role.localId, { name: event.target.value })
                        }
                        placeholder="e.g., Client"
                        type="text"
                        value={role.name}
                      />
                      {error ? (
                        <span
                          className="text-xs font-semibold text-(--danger)"
                          role="alert"
                        >
                          {error}
                        </span>
                      ) : isApprover ? (
                        <span className="text-xs text-(--tertiary)">
                          Approves or rejects, with no fields. Any fields placed
                          for this signer are removed.
                        </span>
                      ) : null}
                    </label>
                  </div>
                </li>
              );
            })}
          </ol>

          <div className="flex flex-wrap items-center gap-3">
            <button
              className="inline-flex min-h-11 items-center justify-center rounded-[0.875rem] bg-(--accent-soft) px-4.5 text-sm font-bold text-(--accent-ink) transition hover:bg-(--accent-soft-hover) disabled:cursor-not-allowed disabled:opacity-50"
              disabled={!canAddRole || isSubmitting}
              onClick={handleAddRole}
              type="button"
            >
              + Add another signer
            </button>
            {!canAddRole ? (
              <p className="text-[0.8125rem] font-semibold text-(--tertiary)">
                Maximum reached
              </p>
            ) : null}
          </div>

          <div className="flex flex-col-reverse gap-3 pt-2 sm:flex-row sm:justify-end">
            {/* The template is already saved and listed, so Back goes to
                the list, where it can be finished later or deleted. */}
            <ShellButton href="/templates" variant="secondary">
              ← Back
            </ShellButton>
            <ShellButton
              disabled={isSubmitting}
              loading={isSubmitting}
              onClick={() => void handleContinue()}
            >
              Next →
            </ShellButton>
          </div>
        </div>
      </section>
    </div>
  );
}
