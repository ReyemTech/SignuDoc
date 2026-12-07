import type { EnvSource } from "./utils/env.ts";

export function isMultiDocumentEnvelopesEnabled(
  env: EnvSource = process.env,
): boolean {
  const value = env.MULTI_DOCUMENT_ENVELOPES_ENABLED;
  if (value === undefined || value === "false") return false;
  if (value === "true") return true;
  throw new Error("MULTI_DOCUMENT_ENVELOPES_ENABLED must be true or false.");
}
