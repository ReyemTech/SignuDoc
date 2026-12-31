import { UploadShell } from "@/components/envelopes/upload-shell";
import { getAuthSession } from "@/lib/auth/server";
import { supportsDirectUploads } from "@/lib/services/storage";
import { buildPendingUploadPrefix } from "@/lib/services/storage-keys";

// A template set up straight from a PDF: upload it, name who signs, place
// the fields. The upload step is the one a new envelope starts with.
export default async function NewTemplatePage() {
  // On Vercel Blob the browser sends the PDF straight to storage, into this
  // user's pending folder. With local storage it goes through the app.
  const session = supportsDirectUploads() ? await getAuthSession() : null;

  return (
    <UploadShell
      directUploadPrefix={
        session ? buildPendingUploadPrefix(session.user.id) : null
      }
      kind="template"
    />
  );
}
