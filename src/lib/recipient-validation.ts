import { emailSchema, nameSchema } from "./schemas/common.ts";

// The wizard's own checks of a recipient's name and email address. They
// follow the same rules the server applies (schemas/common.ts), so a value
// the server would refuse is marked beside its own field instead of
// surfacing as a page-level error (issue #211).

export const MAX_RECIPIENT_NAME_LENGTH = 120;
export const MAX_RECIPIENT_EMAIL_LENGTH = 320;

/** Why a recipient's name would be refused, or null when it is fine. */
export function describeNameProblem(name: string): string | null {
  if (name.trim().length === 0) {
    return "Name is required";
  }

  return nameSchema.safeParse(name).success
    ? null
    : `Use ${String(MAX_RECIPIENT_NAME_LENGTH)} characters or fewer`;
}

/** Why an email address would be refused, or null when it is fine. */
export function describeEmailProblem(email: string): string | null {
  if (email.trim().length > MAX_RECIPIENT_EMAIL_LENGTH) {
    return `Use ${String(MAX_RECIPIENT_EMAIL_LENGTH)} characters or fewer`;
  }

  return emailSchema.safeParse(email).success
    ? null
    : "Enter a valid email address";
}
