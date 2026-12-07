// getRandomValues also works in HTTP contexts where crypto.randomUUID is unavailable.
function randomUploadId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

async function uploadPdfToBlob(key: string, file: File) {
  const { uploadPresigned } = await import("@vercel/blob/client");
  await uploadPresigned(key, file, {
    access: "private",
    contentType: "application/pdf",
    handleUploadUrl: "/api/uploads",
  });
}

export async function createDraftFromUploads(
  files: File[],
  title: string,
  uploadPrefix: string | null,
) {
  const documents = [];
  for (const file of files) {
    let uploadKey: string;
    if (uploadPrefix) {
      uploadKey = uploadPrefix + randomUploadId() + ".pdf";
      await uploadPdfToBlob(uploadKey, file);
    } else {
      const response = await fetch("/api/uploads", {
        method: "POST",
        headers: { "content-type": "application/pdf" },
        body: file,
      });
      if (!response.ok) return response;
      ({ uploadKey } = await response.json());
    }
    documents.push({ filename: file.name, uploadKey });
  }
  return fetch("/api/envelopes", {
    body: JSON.stringify(
      documents.length === 1
        ? { ...documents[0], title }
        : { documents, title },
    ),
    headers: { "content-type": "application/json" },
    method: "POST",
  });
}
