import {
  buildRequestEvidenceMetadata,
  isRequestEvidenceCollectionEnabled,
} from "../cloudfront-evidence.ts";
import { recordAuditEvent } from "./audit.ts";
import type { DbExecutor } from "../db/connection.ts";
import type { AuditActorType } from "../types/domain.ts";

export type RequestEvidenceEvent =
  "document_requested" | "downloaded" | "signing_link_opened";

/** Records evidence from the origin request only; never accepts body/query data. */
export async function recordRequestEvidence(input: {
  actorEmail?: string | null;
  actorType: AuditActorType;
  database?: DbExecutor;
  envelopeId: string;
  event: RequestEvidenceEvent;
  headers: Headers;
  ipAddress?: string | null;
  metadata?: Record<string, unknown>;
  userAgent?: string | null;
}): Promise<void> {
  if (!isRequestEvidenceCollectionEnabled()) return;

  await recordAuditEvent(
    {
      actorEmail: input.actorEmail,
      actorType: input.actorType,
      envelopeId: input.envelopeId,
      event: input.event,
      ipAddress: input.ipAddress,
      metadata: buildRequestEvidenceMetadata(input.metadata, input.headers),
      userAgent: input.userAgent,
    },
    input.database,
  );
}
