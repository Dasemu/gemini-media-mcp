import type { InlineReferenceImage } from "./types.js";

const MAX_REMOTE_IMAGE_BYTES = 20 * 1024 * 1024;

export function sniffImageMime(data: Buffer): InlineReferenceImage["mime_type"] | undefined {
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return undefined;
}

/**
 * Downloads a reference image from a public URL (for example the signed publicUrl of another
 * media server), so clients do not have to relay images as base64. HTTPS only unless
 * ALLOW_HTTP_REFERENCE_URLS=true; capped at 20 MiB and 30 s.
 */
export async function fetchReferenceImage(url: string, fetchImpl: typeof fetch = fetch): Promise<InlineReferenceImage> {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("INVALID_REFERENCE_URL: not a valid URL");
  }
  const allowHttp = process.env.ALLOW_HTTP_REFERENCE_URLS === "true";
  if (parsed.protocol !== "https:" && !(allowHttp && parsed.protocol === "http:")) {
    throw new Error("INVALID_REFERENCE_URL: only https:// URLs are accepted");
  }
  if (parsed.username || parsed.password) throw new Error("INVALID_REFERENCE_URL: URLs with credentials are not accepted");
  const response = await fetchImpl(parsed, { redirect: "follow", signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`REFERENCE_URL_UNAVAILABLE: download failed with HTTP ${response.status}`);
  const declared = Number(response.headers.get("content-length"));
  if (declared && declared > MAX_REMOTE_IMAGE_BYTES) throw new Error("REFERENCE_INPUT_TOO_LARGE: the image at the URL exceeds 20 MiB");
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.length > MAX_REMOTE_IMAGE_BYTES) throw new Error("REFERENCE_INPUT_TOO_LARGE: the image at the URL exceeds 20 MiB");
  const mimeType = sniffImageMime(buffer);
  if (!mimeType) throw new Error("INVALID_REFERENCE_URL: the URL did not return a PNG, JPEG or WebP image");
  return { base64: buffer.toString("base64"), mime_type: mimeType };
}
