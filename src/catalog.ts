import type { ModelSpec } from "./types.js";

export const PRICING_REFERENCE_DATE = "2026-08-14";
export const OMNI_PRICING_REFERENCE_DATE = "2026-12-14";
export const PRICING_SOURCE = "https://ai.google.dev/gemini-api/docs/pricing";

const commonImageRatios = ["1:1", "2:3", "3:2", "3:4", "4:3", "4:5", "5:4", "9:16", "16:9", "21:9"];
const extendedFlashRatios = ["1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9"];

function imageArguments(resolutions: string[], ratios = commonImageRatios, maximumReferenceImages = 14): ModelSpec["arguments"] {
  return [
    { name: "prompt", required: true, description: "Detailed text prompt for the image." },
    {
      name: "reference_images",
      required: false,
      description: "Reference images. Prefer {generation_id,index?} to reuse a completed server-side image, or {url} for an image from another server (e.g. a signed publicUrl); both keep base64 out of the client context. Inline {base64,mime_type} remains supported.",
      format: 'array<({generation_id:uuid,index?:integer=0}|{url:string}|{base64:string,mime_type:"image/png"|"image/jpeg"|"image/webp"})>',
      maximumItems: maximumReferenceImages,
    },
    { name: "resolution", required: false, description: "Requested output image size.", allowedValues: resolutions, default: resolutions.includes("1K") ? "1K" : resolutions[0] },
    { name: "aspect_ratio", required: false, description: "Output image aspect ratio.", allowedValues: ratios, default: "1:1" },
    { name: "image_count", required: false, description: "Number of independent images. The server makes one provider request per image.", allowedValues: [1, 2, 3, 4], default: 1 },
  ];
}

function videoArguments(resolutions: string[]): ModelSpec["arguments"] {
  return [
    { name: "prompt", required: true, description: "Video prompt; may include dialogue, sound and ambience cues." },
    { name: "resolution", required: false, description: "Output resolution. 720p is the cheapest option suitable for social video.", allowedValues: resolutions, default: "720p" },
    { name: "aspect_ratio", required: false, description: "Output orientation.", allowedValues: ["16:9", "9:16"], default: "16:9" },
    { name: "duration_seconds", required: false, description: "Generated clip duration.", allowedValues: [4, 6, 8], default: 8 },
    { name: "with_audio", required: false, description: "Native audio is always generated; false is unsupported.", allowedValues: [true], default: true },
    { name: "seed", required: false, description: "Optional seed (improves repeatability but does not guarantee determinism).", minimum: 0, maximum: 2147483647 },
    { name: "negative_prompt", required: false, description: "What the video must not contain, e.g. 'text, watermark, blurry'." },
    {
      name: "first_frame",
      required: false,
      description: "Image the video starts from (image-to-video): animate a slide, product shot or generated image. Same formats as image reference_images; match aspect_ratio.",
      format: '{generation_id:uuid,index?:integer=0}|{url:string}|{base64:string,mime_type:"image/png"|"image/jpeg"|"image/webp"}',
    },
    {
      name: "last_frame",
      required: false,
      description: "Image the video ends on (interpolation between first_frame and last_frame). Requires first_frame.",
      format: '{generation_id:uuid,index?:integer=0}|{url:string}|{base64:string,mime_type:"image/png"|"image/jpeg"|"image/webp"}',
    },
    {
      name: "reference_images",
      required: false,
      description: "Up to 3 asset images (a person, product or logo) whose look the model keeps in the video. Cannot be combined with first_frame.",
      format: 'array<({generation_id:uuid,index?:integer=0}|{url:string}|{base64:string,mime_type:"image/png"|"image/jpeg"|"image/webp"})>',
      maximumItems: 3,
    },
  ];
}

export const MODEL_CATALOG: ModelSpec[] = [
  {
    name: "gemini-3-pro-image",
    aliases: ["nano-banana-pro"],
    description: "Nano Banana Pro; professional assets, complex instructions and high-quality text rendering up to 4K.",
    type: "image",
    canonicalApiModel: "gemini-3-pro-image",
    arguments: imageArguments(["1K", "2K", "4K"], commonImageRatios, 14),
    pricing: { currency: "USD", referenceDate: PRICING_REFERENCE_DATE, basis: "per output image (text input/tokens excluded)", rates: { "1K": 0.134, "2K": 0.134, "4K": 0.24 }, source: PRICING_SOURCE },
  },
  {
    name: "gemini-3.1-flash-image",
    aliases: ["nano-banana-2"],
    description: "Nano Banana 2; recommended balance of quality, latency and cost, with 0.5K through 4K output.",
    type: "image",
    canonicalApiModel: "gemini-3.1-flash-image",
    arguments: imageArguments(["0.5K", "1K", "2K", "4K"], extendedFlashRatios, 14),
    pricing: { currency: "USD", referenceDate: PRICING_REFERENCE_DATE, basis: "per output image (text input/tokens excluded)", rates: { "0.5K": 0.045, "1K": 0.067, "2K": 0.101, "4K": 0.151 }, source: PRICING_SOURCE },
  },
  {
    name: "gemini-3.1-flash-lite-image",
    aliases: ["nano-banana-2-lite"],
    description: "Nano Banana 2 Lite; lowest-latency and lowest-cost 1K image generation.",
    type: "image",
    canonicalApiModel: "gemini-3.1-flash-lite-image",
    arguments: imageArguments(["1K"], commonImageRatios, 14),
    pricing: { currency: "USD", referenceDate: PRICING_REFERENCE_DATE, basis: "per output image (text input/tokens excluded)", rates: { "1K": 0.0336 }, source: PRICING_SOURCE },
  },
  {
    name: "gemini-2.5-flash-image",
    aliases: ["nano-banana"],
    description: "Original Nano Banana; efficient fixed-resolution 1K image generation.",
    type: "image",
    canonicalApiModel: "gemini-2.5-flash-image",
    arguments: imageArguments(["1K"], commonImageRatios, 3),
    pricing: { currency: "USD", referenceDate: PRICING_REFERENCE_DATE, basis: "per output image (text input/tokens excluded)", rates: { "1K": 0.039 }, source: PRICING_SOURCE },
  },
  {
    name: "gemini-omni-flash",
    aliases: ["gemini-omni-1.2-flash", "omni-flash", "veo-3.1", "veo-3.1-standard", "veo-3.1-fast", "veo-3.1-lite"],
    description: "Gemini Omni 1.2 Flash; video with native audio from text, a first frame or asset references. Replaces Veo 3.1 (its preview models were shut down on the Gemini API on 2026-10-22); the old veo-3.1* names are aliases.",
    type: "video",
    canonicalApiModel: "gemini-omni-1.2-flash",
    arguments: videoArguments(["360p", "720p", "1080p", "4k"]),
    pricing: { currency: "USD", referenceDate: OMNI_PRICING_REFERENCE_DATE, basis: "per generated second, with audio ($12 per 1M video output tokens)", rates: { "360p": 0.023, "720p": 0.07, "1080p": 0.104, "4k": 0.209 }, source: PRICING_SOURCE },
  },
];

export function resolveModel(requested: string, type?: "image" | "video"): ModelSpec {
  const normalized = requested.trim().toLowerCase();
  const model = MODEL_CATALOG.find((item) =>
    (item.name.toLowerCase() === normalized || item.aliases.some((alias) => alias.toLowerCase() === normalized)) &&
    (!type || item.type === type),
  );
  if (!model) throw new Error(`Unsupported ${type ?? "generation"} model: ${requested}`);
  return model;
}

export function estimateCost(model: ModelSpec, args: Record<string, unknown>): number {
  if (model.type === "image") {
    const resolution = String(args.resolution ?? "1K");
    const count = Number(args.image_count ?? 1);
    return roundUsd((model.pricing.rates[resolution] ?? 0) * count);
  }
  const resolution = String(args.resolution ?? "720p");
  const seconds = Number(args.duration_seconds ?? 8);
  return roundUsd((model.pricing.rates[resolution] ?? 0) * seconds);
}

function roundUsd(value: number): number {
  return Math.round(value * 10000) / 10000;
}
