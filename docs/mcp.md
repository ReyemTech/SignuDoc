# SignuDoc MCP server

SignuDoc includes a stateless Model Context Protocol (MCP) server at
`https://<your-signudoc-host>/mcp`. It uses Streamable HTTP and a SignuDoc
API key. The same endpoint remains available at `/api/mcp` for compatibility.
An administrator creates a **Prepare drafts** key under **Settings,
Organization, API keys**, then stores it in the MCP client's secret settings.

The MCP endpoint accepts only the `prepare` scope. It can create drafts and
read envelopes created by that same key. It cannot send, void, remind, sign, or
change an envelope after sending. The owner must open the review link, check
the draft, and send it from the SignuDoc dashboard. There is no send tool or
send option in draft creation.

## Configure Codex

Set the key in the environment used to run Codex; do not commit it to a
repository or put it in a shared configuration file:

```sh
export SIGNUDOC_API_KEY='sdk_your_prepare_key'
```

Add the remote server to `~/.codex/config.toml`:

```toml
[mcp_servers.signudoc]
url = "https://sign.example.com/mcp"
bearer_token_env_var = "SIGNUDOC_API_KEY"
```

Replace the example host with your install. Restart or reload Codex and check
that these tools are available:

- `request_pdf_upload`
- `create_envelope_draft`
- `list_envelopes`
- `get_envelope`
- `list_envelope_events`
- `download_envelope_file`

## Configure another MCP client

Add a remote **Streamable HTTP** MCP server with URL
`https://sign.example.com/mcp` and HTTP Bearer authentication. Enter the
`prepare` key in the client's secret or credential store. For clients that
use JSON configuration, the shape is typically:

```json
{
  "mcpServers": {
    "signudoc": {
      "type": "http",
      "url": "https://sign.example.com/mcp",
      "headers": {
        "Authorization": "Bearer sdk_your_prepare_key"
      }
    }
  }
}
```

Use the client's protected secret substitution in place of the example key
when it provides one. This JSON shape is not a shared MCP configuration
standard; follow the client's documentation if its field names differ.

## Create an envelope draft

For a PDF no larger than **3 MiB**, pass its base64 content directly to
`create_envelope_draft`. Include an idempotency key for safe retries, signer
references, and at least one field assigned to a signer. A field's `signer`
value must match a signer's `ref`.

Example tool arguments:

```json
{
  "idempotencyKey": "contract-2026-0042",
  "title": "Consulting agreement",
  "filename": "agreement.pdf",
  "pdfBase64": "JVBERi0xLjQK...",
  "signers": [
    { "ref": "client", "name": "Casey Client", "email": "casey@example.com" }
  ],
  "fields": [
    {
      "signer": "client",
      "type": "signature",
      "page": 2,
      "x": 0.12,
      "y": 0.78,
      "width": 0.32,
      "height": 0.06
    }
  ],
  "copyRecipients": [{ "name": "Records", "email": "records@example.com" }],
  "metadata": { "externalReference": "contract-2026-0042" }
}
```

The `x` and `y` coordinates are normalized fractions from `0` to `1`.
`x` starts at the page's left edge and `y` starts at its top edge. `width`
and `height` are normalized fractions of the page dimensions; `page` starts
at `1`.

The tool returns an unsent draft and a dashboard review URL. It never sends
the document. If the key and request are retried, SignuDoc returns the first
draft instead of creating another one.

### Larger PDFs

When the install uses Vercel Blob or S3 storage, call `request_pdf_upload`
first. It returns a short-lived URL, upload ID, method, size limit, and either
required headers (PUT) or form fields (POST). Upload the PDF directly to that
URL, then call `create_envelope_draft` with the returned `uploadId` instead of
`pdfBase64`. SignuDoc checks the size and PDF data on the server, binds the
upload to its requesting user, allows it to create one draft, then deletes the
pending object. Local-disk installs with multi-document envelopes enabled also issue upload targets. A target with `requiresApiKey: true` accepts an authenticated PUT to SignuDoc with the same prepare key. Send the PDF bytes with `Content-Type: application/pdf`.

Blob uses a single-use PUT URL:

```sh
curl -X PUT "$UPLOAD_URL" \
  -H 'content-type: application/pdf' \
  --data-binary @agreement.pdf
```

For S3, send a multipart POST with every field returned by the tool. Keep the
`file` part last; the example shows the shape, while field names and values
must come from that upload response (including any session token field):

```sh
curl -X POST "$UPLOAD_URL" \
  -F "Content-Type=application/pdf" \
  -F "bucket=$S3_BUCKET_FIELD" \
  -F "X-Amz-Algorithm=$S3_ALGORITHM" \
  -F "X-Amz-Credential=$S3_CREDENTIAL" \
  -F "X-Amz-Date=$S3_DATE" \
  -F "key=$S3_KEY" \
  -F "Policy=$S3_POLICY" \
  -F "X-Amz-Signature=$S3_SIGNATURE" \
  -F "file=@agreement.pdf;type=application/pdf"
```

Use all returned S3 form fields exactly as provided. The session-token field
is present only when the credential chain supplies one; add its returned
`-F` field before `file` when present. The policy restricts
the key to this user's unique pending path, `Content-Type` to
`application/pdf`, and the object size to the configured upload limit. A POST
target can be submitted again until it expires; the persistent consumption
marker prevents another draft from using the same upload.

**S3 lifecycle requirement:** configure the bucket to expire objects under
the `uploads/` prefix after one day. This removes unused pending uploads and
consumption markers. Keep this lifetime longer than the 10-minute upload URL
so a still-valid URL cannot outlive its marker. Ceph RGW's [current S3
compatibility matrix](https://docs.ceph.com/en/latest/radosgw/s3/) lists POST
Object and presigned URLs as supported, and the [Red Hat Ceph 9 guide](https://docs.redhat.com/en/documentation/red_hat_ceph_storage/9/html/developer_guide/ceph-object-gateway-and-the-s3-api)
documents conditional `PutObject` writes. Test the policy conditions and
conditional-write behavior with the specific Ceph release you run. The
server checks file size and PDF content again when it creates the draft.
If bucket versioning is enabled, also expire noncurrent versions and expired
delete markers under `uploads/` so cleanup remains bounded.

If direct upload is unavailable, use inline PDF data up to 3 MiB.

### Create a draft with multiple PDFs

On an install with `MULTI_DOCUMENT_ENVELOPES_ENABLED=true` and direct upload targets, request a separate upload target for each PDF. Pass an ordered `documents` array to `create_envelope_draft`. Each item has a `filename` and its own `uploadId`. Set each field's `documentId` to the corresponding `uploadId` and number its pages from 1. Supply file names inside the collection and omit the top-level file arguments. The draft response lists stable document IDs and authenticated source preview URLs in the same order.

## Inspect envelopes and files

`list_envelopes` supports `status` (`draft`, `sent`, `completed`, `declined`,
or `voided`), `limit` (1–100), and `cursor`. Continue with the returned
`nextCursor`. `get_envelope` returns current envelope state and signer or
approver progress. `list_envelope_events` returns the audit events oldest
first. All reads from a prepare key are limited to envelopes created by that
key.

`download_envelope_file` accepts `signed` or `certificate` and returns the
PDF as a binary MCP resource when it is ready. A signed PDF is available once
all signers complete; the certificate is available after completion, decline,
or void. A not-ready response includes no file bytes.

## Rotate or revoke a key

API keys are shown once. Keep them in a secret store, rotate them by creating
a replacement Prepare drafts key and updating the MCP client, then revoke the
old key under **Settings, Organization, API keys**. Revocation takes effect
immediately. Removing the administrator's role also revokes their keys. Key
creation and revocation are recorded in the site audit trail. See the [API
guide](api.md#keys) for key lifetime and ownership details.
