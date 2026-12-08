import { enabledCloudFrontEvidence } from "@/lib/cloudfront-evidence";
import { acknowledgeSigningRequest } from "@/lib/signing-route";

export async function POST(
  request: Request,
  context: { params: Promise<{ token: string }> },
) {
  const { token } = await context.params;
  return acknowledgeSigningRequest(
    request,
    token,
    "approval",
    enabledCloudFrontEvidence(request.headers),
  );
}
