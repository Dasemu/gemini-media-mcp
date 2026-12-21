# Gemini Veo Media MCP

Remote, stateless (Streamable HTTP) MCP server for image generation with Gemini and video generation with Gemini Omni Flash (Veo 3.1 names are accepted as aliases; the Veo preview models were shut down on the Gemini API on 2026-10-22). It follows the `submit + poll` contract: `generate_image`/`generate_video` return a UUID immediately and `query_tasks` delivers the final result.

## Quick start

```sh
npm ci
cp .env.example .env   # fill in GEMINI_API_KEY and the other values
npm run dev            # or: npm run build && npm start
```

Available tools: `who_am_i`, `generate_image`, `generate_video`, `compose_video_overlay`, `query_tasks`, `get_file` (MCP file download) and `upload_reference_image` (MCP file upload), see docs/media-delivery.md, `get_usage`.

`generate_video` also supports image-to-video. Use `first_frame` to animate a carousel slide or a generated image, and optionally `last_frame` to interpolate between two images. Use up to 3 asset `reference_images` to keep a person, product or logo consistent, and `negative_prompt` to say what to avoid. Images are given as `{generation_id, index?}`, `{url}` or `{base64, mime_type}`, the same as for images.

## Deploying with remote-mcp-manager

The Nixpacks config (`nixpacks.toml`, which installs `ffmpeg`) lets [remote-mcp-manager](https://github.com/Dasemu/remote-mcp-manager)
build and run this server: install it from this repo's URL, set `GEMINI_API_KEY` and
`PUBLIC_MEDIA_SIGNING_SECRET` (>= 32 chars), and use the manager's authenticated
`https://<your-domain>/mcp/<slug>` URL from your MCP client. The manager injects `HOST`/`PORT`.
Note that the manager only proxies the MCP path: the signed public-media download route is not
reachable through it (see [`docs/deployment.md`](docs/deployment.md)).

## Documentation

- [`docs/api.md`](docs/api.md) - Google credentials, tools, image references and overlay composition.
- [`docs/media-delivery.md`](docs/media-delivery.md) - media delivery, limits and retention.
- [`docs/deployment.md`](docs/deployment.md) - deployment on LXC 210 (Alpine/OpenRC) and the paid integration test.
- [`docs/integration.md`](docs/integration.md) - registering the server as a Claude.ai / Cowork connector.
- [`CLAUDE.md`](CLAUDE.md) - commands, architecture and conventions for development.
