// The rules for the fields a signer answers by choosing or by typing a
// number: dropdowns, radio buttons, groups of checkboxes and number fields. Shared by the field
// editor, the signing page and the server, so all three agree.

import {
  splitIntoWholeCharacters,
  toWellFormedText,
} from "./whole-characters.ts";

export const MAX_FIELD_OPTIONS = 20;
export const MAX_FIELD_OPTION_LENGTH = 80;
export const MIN_FIELD_OPTIONS = 2;
export const MAX_RADIO_GROUP_BUTTONS = 20;
export const MAX_CHECKBOX_GROUP_BOXES = 20;
export const MAX_NUMBER_ENTRY_LENGTH = 40;

export const NUMBER_ENTRY_MESSAGE = "Enter a number, such as 1250 or 12.5.";

// Plain digits with an optional sign and decimal part, or the same with a
// comma between every three digits. A comma used as a decimal mark ("12,5")
// is refused rather than guessed at: read one way it is twelve and a half,
// read the other it is one hundred and twenty-five.
const PLAIN_NUMBER = /^[+-]?\d{1,18}(\.\d{1,10})?$/;
const GROUPED_NUMBER = /^[+-]?\d{1,3}(,\d{3}){1,5}(\.\d{1,10})?$/;

/** True for what a signer may leave in a number field. */
export function isNumberEntry(value: string): boolean {
  const trimmed = value.trim();

  return (
    trimmed.length <= MAX_NUMBER_ENTRY_LENGTH &&
    (PLAIN_NUMBER.test(trimmed) || GROUPED_NUMBER.test(trimmed))
  );
}

function countCodePoints(value: string): number {
  let count = 0;

  for (let index = 0; index < value.length; index += 1) {
    if ((value.codePointAt(index) ?? 0) > 0xffff) {
      index += 1;
    }

    count += 1;
  }

  return count;
}

// Shortens a choice to at most maxCodePoints Unicode code points (matching the
// server's limit), cutting only between whole characters so a surrogate pair
// or joined emoji is never split in half.
function truncateChoiceText(value: string, maxCodePoints: number): string {
  const wellFormed = toWellFormedText(value);

  if (wellFormed.length <= maxCodePoints) {
    return wellFormed;
  }

  if (countCodePoints(wellFormed) <= maxCodePoints) {
    return wellFormed;
  }

  let result = "";
  let usedCodePoints = 0;

  for (const segment of splitIntoWholeCharacters(wellFormed)) {
    const segmentCodePoints = countCodePoints(segment);

    if (usedCodePoints + segmentCodePoints > maxCodePoints) {
      break;
    }

    result += segment;
    usedCodePoints += segmentCodePoints;
  }

  return result;
}

/**
 * The choices typed into the editor, one per line: trimmed, with empty
 * lines and repeats dropped, and no more than a dropdown can hold.
 */
export function parseOptionLines(text: string): string[] {
  const options: string[] = [];

  for (const line of text.split(/\r?\n/)) {
    const option = truncateChoiceText(
      line.trim(),
      MAX_FIELD_OPTION_LENGTH,
    ).trim();

    if (option && !options.includes(option)) {
      options.push(option);
    }

    if (options.length === MAX_FIELD_OPTIONS) {
      break;
    }
  }

  return options;
}

/**
 * What the editor's box for a dropdown's choices should show: the text as
 * it was typed there, for as long as that text still gives the saved
 * choices, and otherwise the saved choices.
 *
 * The box keeps what was typed so that a trailing space or an empty line
 * survives in mid-thought. But the field editor is on the page twice, for
 * narrow and for wide screens, and only one of the two is typed in. What
 * the other one holds goes stale, and it must not be what the sender types
 * on top of after the window changes width.
 */
export function optionsTextToShow(
  typedText: string,
  savedOptions: readonly string[] | null | undefined,
): string {
  const saved = savedOptions ?? [];
  const typed = parseOptionLines(typedText);

  return typed.length === saved.length &&
    typed.every((option, index) => option === saved[index])
    ? typedText
    : saved.join("\n");
}

/** The same for the box that holds a radio button's label. */
export function labelTextToShow(
  typedText: string,
  savedLabel: string | null | undefined,
): string {
  const saved = savedLabel ?? "";

  return typedText.trim() === saved ? typedText : saved;
}

/**
 * How many boxes of a checkbox group the signer must tick: at least, at
 * most or exactly a number of them, or all of them.
 */
export const selectionRules = [
  "at_least",
  "at_most",
  "exactly",
  "all",
] as const;

export type SelectionRule = (typeof selectionRules)[number];

type ChoiceField = {
  groupId?: string | null;
  options?: readonly string[] | null;
  required: boolean;
  selectionCount?: number | null;
  selectionRule?: SelectionRule | null;
  signerId: string;
  type: string;
};

/** True for a checkbox that is answered together with others. */
export function isGroupedCheckbox(
  field: Pick<ChoiceField, "groupId" | "type">,
): boolean {
  return field.type === "checkbox" && Boolean(field.groupId);
}

/** True for a field answered as part of a group: radio buttons, grouped checkboxes. */
function isGroupedField(field: Pick<ChoiceField, "groupId" | "type">): boolean {
  return (
    (field.type === "radio" || field.type === "checkbox") &&
    Boolean(field.groupId)
  );
}

/**
 * The fewest and the most boxes a group of `size` checkboxes may have
 * ticked under its rule.
 */
export function selectionBounds(
  rule: SelectionRule,
  count: number | null | undefined,
  size: number,
): { max: number; min: number } {
  const wanted = count ?? 1;

  switch (rule) {
    case "at_least":
      return { max: size, min: wanted };
    case "at_most":
      return { max: wanted, min: 0 };
    case "exactly":
      return { max: wanted, min: wanted };
    case "all":
      return { max: size, min: size };
  }
}

/**
 * Whether a checkbox group's rule asks for at least one ticked box. The
 * boxes of such a group are required; those of an "at most" group are not.
 */
export function selectionRuleNeedsAnswer(rule: SelectionRule): boolean {
  return rule !== "at_most";
}

function boxes(count: number): string {
  return count === 1 ? "1 box" : `${String(count)} boxes`;
}

/** The rule of a checkbox group, as an instruction to the signer. */
export function describeSelectionRule(
  rule: SelectionRule,
  count: number | null | undefined,
): string {
  const wanted = count ?? 1;

  switch (rule) {
    case "at_least":
      return `Tick at least ${boxes(wanted)}`;
    case "at_most":
      return `Tick at most ${boxes(wanted)}`;
    case "exactly":
      return `Tick exactly ${boxes(wanted)}`;
    case "all":
      return "Tick every box";
  }
}

export type ChoiceFieldProblem = {
  kind:
    | "checkbox_group_rule"
    | "checkbox_group_size"
    | "dropdown_options"
    | "radio_group_size";
  signerId: string;
};

/**
 * What still has to be fixed before an envelope can be sent: a dropdown
 * with fewer than two choices, a radio button or checkbox group with a
 * single member, or a checkbox group whose rule asks for more boxes than it
 * has. A draft may be saved in any of these states, because the editor
 * saves as the sender works.
 */
export function findChoiceFieldProblem(
  fields: readonly ChoiceField[],
): ChoiceFieldProblem | null {
  const groupSizes = new Map<string, { count: number; signerId: string }>();
  const checkboxGroups = new Map<
    string,
    {
      count: number;
      selectionCount: number | null | undefined;
      selectionRule: SelectionRule | null | undefined;
      signerId: string;
    }
  >();

  for (const field of fields) {
    if (
      field.type === "dropdown" &&
      (field.options?.length ?? 0) < MIN_FIELD_OPTIONS
    ) {
      return { kind: "dropdown_options", signerId: field.signerId };
    }

    if (field.type === "radio" && field.groupId) {
      const group = groupSizes.get(field.groupId);

      if (group) {
        group.count += 1;
      } else {
        groupSizes.set(field.groupId, { count: 1, signerId: field.signerId });
      }
    }

    if (field.type === "checkbox" && field.groupId) {
      const group = checkboxGroups.get(field.groupId);

      if (group) {
        group.count += 1;
      } else {
        checkboxGroups.set(field.groupId, {
          count: 1,
          selectionCount: field.selectionCount,
          selectionRule: field.selectionRule,
          signerId: field.signerId,
        });
      }
    }
  }

  for (const group of groupSizes.values()) {
    if (group.count < MIN_FIELD_OPTIONS) {
      return { kind: "radio_group_size", signerId: group.signerId };
    }
  }

  for (const group of checkboxGroups.values()) {
    if (group.count < MIN_FIELD_OPTIONS) {
      return { kind: "checkbox_group_size", signerId: group.signerId };
    }

    // "At most" any number is always possible: ticking none is allowed.
    if (
      group.selectionRule !== "at_most" &&
      selectionBounds(
        group.selectionRule ?? "at_least",
        group.selectionCount,
        group.count,
      ).min > group.count
    ) {
      return { kind: "checkbox_group_rule", signerId: group.signerId };
    }
  }

  return null;
}

export function describeChoiceFieldProblem(
  problem: ChoiceFieldProblem,
  signerName: string,
): string {
  switch (problem.kind) {
    case "dropdown_options":
      return `A dropdown for ${signerName} needs at least two choices. Select it and add them.`;
    case "radio_group_size":
      return `A radio button for ${signerName} is on its own. Add another button to its group, or remove it.`;
    case "checkbox_group_size":
      return `A checkbox group for ${signerName} has only one box. Add another box to the group, or remove it.`;
    case "checkbox_group_rule":
      return `A checkbox group for ${signerName} asks for more ticked boxes than it has. Add boxes, or lower the number.`;
  }
}

/**
 * How many things a signer is asked to do, counting a group of radio
 * buttons or of checkboxes as one.
 */
export function countAnswerableFields<
  Field extends Pick<ChoiceField, "groupId" | "type">,
>(fields: readonly Field[], counts: (field: Field) => boolean): number {
  const seenGroups = new Set<string>();
  let total = 0;

  for (const field of fields) {
    if (!counts(field)) {
      continue;
    }

    if (isGroupedField(field) && field.groupId) {
      if (seenGroups.has(field.groupId)) {
        continue;
      }

      seenGroups.add(field.groupId);
    }

    total += 1;
  }

  return total;
}

export const DROPDOWN_ENTRY_MESSAGE =
  "Choose one of the listed options in each dropdown.";

/**
 * What is wrong with what a signer entered in a number or dropdown field,
 * or null when it can go on the document as it is.
 */
export function describeEntryProblem(
  field: Pick<ChoiceField, "options" | "type">,
  value: string,
): string | null {
  if (field.type === "number" && !isNumberEntry(value)) {
    return NUMBER_ENTRY_MESSAGE;
  }

  if (field.type === "dropdown" && !(field.options ?? []).includes(value)) {
    return DROPDOWN_ENTRY_MESSAGE;
  }

  return null;
}

export type RadioGroupVerdict = "missing" | "ok" | "too_many";

/**
 * Judges the radio buttons group by group: never more than one chosen, and
 * exactly one where the group is required.
 */
export function judgeRadioGroups<Field extends ChoiceField>(
  fields: readonly Field[],
  isChosen: (field: Field) => boolean,
): RadioGroupVerdict {
  const groups = new Map<string, { chosen: number; required: boolean }>();

  for (const field of fields) {
    if (field.type !== "radio" || !field.groupId) {
      continue;
    }

    const group = groups.get(field.groupId) ?? { chosen: 0, required: false };

    group.required ||= field.required;

    if (isChosen(field)) {
      group.chosen += 1;
    }

    groups.set(field.groupId, group);
  }

  let verdict: RadioGroupVerdict = "ok";

  for (const group of groups.values()) {
    if (group.chosen > 1) {
      return "too_many";
    }

    if (group.required && group.chosen === 0) {
      verdict = "missing";
    }
  }

  return verdict;
}

export type CheckboxGroupProblem = {
  groupId: string;
  kind: "too_few" | "too_many";
  selectionCount: number | null;
  selectionRule: SelectionRule;
};

/**
 * Judges the checkbox groups against their rules, and returns a group with
 * too many boxes ticked, else the first group with too few, or null. A group
 * with too many comes first so the signer is told about it even while an
 * earlier group still waits for an answer.
 */
export function judgeCheckboxGroups<Field extends ChoiceField>(
  fields: readonly Field[],
  isChecked: (field: Field) => boolean,
): CheckboxGroupProblem | null {
  const groups = new Map<
    string,
    {
      checked: number;
      selectionCount: number | null;
      selectionRule: SelectionRule;
      size: number;
    }
  >();

  for (const field of fields) {
    if (field.type !== "checkbox" || !field.groupId) {
      continue;
    }

    const group = groups.get(field.groupId) ?? {
      checked: 0,
      selectionCount: field.selectionCount ?? null,
      selectionRule: field.selectionRule ?? "at_least",
      size: 0,
    };

    group.size += 1;

    if (isChecked(field)) {
      group.checked += 1;
    }

    groups.set(field.groupId, group);
  }

  let tooFew: CheckboxGroupProblem | null = null;

  for (const [groupId, group] of groups) {
    const { max, min } = selectionBounds(
      group.selectionRule,
      group.selectionCount,
      group.size,
    );
    const problem = {
      groupId,
      selectionCount: group.selectionCount,
      selectionRule: group.selectionRule,
    };

    if (group.checked > max) {
      return { ...problem, kind: "too_many" };
    }

    if (group.checked < min) {
      tooFew ??= { ...problem, kind: "too_few" };
    }
  }

  return tooFew;
}

/** What a signer is told about a checkbox group they have not answered right. */
export function describeCheckboxGroupProblem(
  problem: CheckboxGroupProblem,
): string {
  return `${describeSelectionRule(problem.selectionRule, problem.selectionCount)} in each checkbox group.`;
}
