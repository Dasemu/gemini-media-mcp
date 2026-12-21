# Media delivery and limits

`query_tasks` uses `include_base64=false` by default so binaries do not accidentally enter the LLM context. Each output returns `index`, `mimeType`, `sizeBytes`, `sha256`, the protected `downloadUrl` and a signed `publicUrl` that Meta can download without credentials. Base64 remains available explicitly with `include_base64=true` when the job's aggregate binary size is at most **25 MiB exactly (26,214,400 bytes)**.

`publicUrl` uses the same domain under `/media-mcp/public-media/...`, carries an HMAC signature bound to the file name and expiry, and lasts 24 hours by default (`PUBLIC_MEDIA_URL_TTL_SECONDS=86400`). The route accepts neither Basic nor Bearer because Meta must read it directly; without a valid signature it responds 403 and an expired signature responds 410. Each later `query_tasks` call issues a fresh URL while the result is still retained.

The `downloadUrl` under `/media-mcp/media/...` stays protected by the connector's HTTP Basic credentials. A Google, GCS or third-party CDN URL is never returned. The HMAC key (`PUBLIC_MEDIA_SIGNING_SECRET`, minimum 32 characters) exists only on the server and never appears in schemas, logs or responses.

To publish without copying or moving base64, pass `outputs[].publicUrl` directly to SocialMCP's `publish_post` as `imageUrl`, `videoUrl` or `media[].url`. Do not call `upload_media` first.

Completed results are stored on disk, indexed by `generationId`, with bytes, MIME type, SHA-256 and index in an atomic manifest. They are restored after a service restart and kept **7 days (168 hours)** by default via `MEDIA_RETENTION_HOURS`. A task cleans up files and manifests every 15 minutes; small tombstones are kept for 30 days to distinguish purged IDs from nonexistent ones. Jobs still pending remain volatile in-memory state.

A single artifact larger than 300 MiB is rejected to protect the LXC disk. There are no silent retries for moderation or validation failures; only up to 2 retries (3 attempts in total), logged, for 429, 5xx and transient network failures.


## File downloads (MCP files extension)

`get_file` hands a completed generation to the client as a file download, following the experimental MCP extension `io.modelcontextprotocol/files` (`downloads` in the result `_meta`). It returns the same HMAC-signed `/public-media/` URL that `query_tasks` exposes, with `size`, base64url SHA-256 and `credentials: "omit"`; the URL is not repeated in the result text.

- The file is only offered when the call itself declares `download` in `params._meta["io.modelcontextprotocol/clientCapabilities"]` (MCP revision 2026-07-28 clients). Other clients get a text result saying no file was delivered, pointing to `outputs[].publicUrl`.
- Claude only transfers files for connectors added from the Connectors Directory whose file hosts Anthropic approved. The host of `PUBLIC_BASE_URL` must be one of them.
- With remote-mcp-manager only `/mcp` is proxied, so `PUBLIC_BASE_URL` must point at a host that serves `/public-media/` directly.

### File uploads

`upload_reference_image(file)` receives an image the user attached in Claude (PNG or JPEG, up to `MAX_REFERENCE_UPLOAD_MB`, default 20) and keeps it as a retained image generation (`model: "uploaded"`). The result's `reference: {generation_id, index: 0}` goes straight into `reference_images`, `first_frame` or `last_frame`.

1. First call: the client sends only the file's metadata; the server answers `input_required` with an upload target `$MCP_PUBLIC_URL/files/<random id>` (`PUT`, `credentials: "omit"`).
2. The client PUTs the bytes there. `UploadStaging` (`src/file-transfer.ts`) accepts exactly the declared size, once, within an hour.
3. Second call (same arguments + `requestState`): size, digest and image type are checked, the file becomes a generation and the staged copy is deleted.

The server now runs on the MCP TypeScript SDK 2.x (`@modelcontextprotocol/server`, zod 4) and still answers 2025-era clients statelessly. `MCP_PUBLIC_URL` (falls back to `PUBLIC_BASE_URL`) must be a host that Anthropic approved for the connector, and the reverse proxy must pass `/files/<id>` to this server without basic auth (see `deploy/nginx-location.conf`) (remote-mcp-manager does it automatically). `FILE_STAGING_DIR` defaults to `$TMPDIR/mcp-files`.

### Link-based transfers (no extension, no approval)

Claude only uses the extension for connectors from its directory with approved hosts. Any other client can use plain URLs through the same staging area: `create_upload_url()` returns a one-shot `upload_url` (an hour, up to `MAX_REFERENCE_UPLOAD_MB`) and an `upload_id`; send the file with `curl -sf -X PUT --data-binary @ref.png '<upload_url>'` and call `claim_uploaded_image(upload_id)`, which returns the same `reference: {generation_id, index: 0}` as `upload_reference_image`. Downloads need no extension either: `query_tasks` already returns an expiring signed `outputs[].publicUrl` to `curl -O` or open in a browser.
