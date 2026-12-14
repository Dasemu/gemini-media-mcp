import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import test, { after } from "node:test";
import { normalizeArguments } from "../src/arguments.js";
import { estimateCost, resolveModel } from "../src/catalog.js";
import { JobManager } from "../src/jobs.js";
import { ensureMediaDir, loadPersistedJob, mediaDir, outputPayload, persistCompletedJob, purgeGeneration, storeBase64 } from "../src/media.js";
import { isTransient } from "../src/retry.js";
import type { GenerationJob } from "../src/types.js";

await ensureMediaDir();
after(async () => { await rm(mediaDir, { recursive: true, force: true }); });

test("veo-3.1* names resolve to Gemini Omni Flash and pricing is per second", () => {
  for (const name of ["veo-3.1", "veo-3.1-fast", "veo-3.1-lite", "gemini-omni-flash", "gemini-omni-1.2-flash"]) {
    assert.equal(resolveModel(name, "video").canonicalApiModel, "gemini-omni-1.2-flash");
  }
  const model = resolveModel("veo-3.1-lite", "video");
  const args = normalizeArguments(model, [
    { name: "prompt", value: "A short vertical brand film" },
    { name: "resolution", value: "720p" },
    { name: "duration_seconds", value: 8 },
  ]);
  assert.equal(estimateCost(model, args), 0.56);
});

test("rejects audio=false and accepts short 1080p clips", () => {
  const model = resolveModel("gemini-omni-flash", "video");
  assert.doesNotThrow(() => normalizeArguments(model, [{ name: "prompt", value: "x" }, { name: "resolution", value: "1080p" }, { name: "duration_seconds", value: 4 }]));
  assert.throws(() => normalizeArguments(model, [{ name: "prompt", value: "x" }, { name: "with_audio", value: false }]), /Invalid 'with_audio'.*Allowed: true/);
});

test("only transient provider errors are retryable", () => {
  assert.equal(isTransient({ status: 429 }), true);
  assert.equal(isTransient({ status: 503 }), true);
  assert.equal(isTransient({ status: 400 }), false);
});

test("accepts a valid inline reference image and rejects mismatched MIME", () => {
  const model = resolveModel("nano-banana-2", "image");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");
  const args = normalizeArguments(model, [
    { name: "prompt", value: "Continue this visual style" },
    { name: "reference_images", value: [{ base64: png, mime_type: "image/png" }] },
  ]);
  assert.equal((args.reference_images as unknown[]).length, 1);
  assert.throws(() => normalizeArguments(model, [
    { name: "prompt", value: "Continue this visual style" },
    { name: "reference_images", value: [{ base64: png, mime_type: "image/jpeg" }] },
  ]), /content does not match image\/jpeg/);
});

test("resolves a generation_id reference and a mixed reference array", async () => {
  const manager = managerWithJobs();
  const source = await completedImageJob();
  injectJob(manager, source);
  const inline = tinyPng();
  const resolved = await manager.resolveImageReferences({ reference_images: [
    { generation_id: source.generationId, index: 0 },
    { base64: inline, mime_type: "image/png" },
  ] });
  const references = resolved.reference_images as Array<Record<string, unknown>>;
  assert.equal(references.length, 2);
  assert.equal(references[0].mime_type, "image/png");
  assert.equal(references[0].base64, inline);
  assert.equal(references[1].base64, inline);
});

test("generation_id reference reports nonexistent generation", async () => {
  const manager = managerWithJobs();
  await assert.rejects(
    manager.resolveImageReferences({ reference_images: [{ generation_id: randomUUID(), index: 0 }] }),
    /REFERENCE_GENERATION_NOT_FOUND/,
  );
});

test("generation_id reference reports generation not completed", async () => {
  const manager = managerWithJobs();
  const source = jobFixture({ status: "RUNNING" });
  injectJob(manager, source);
  await assert.rejects(
    manager.resolveImageReferences({ reference_images: [{ generation_id: source.generationId, index: 0 }] }),
    /REFERENCE_GENERATION_NOT_COMPLETED.*RUNNING/,
  );
});

test("generation_id reference reports output index out of range", async () => {
  const manager = managerWithJobs();
  const source = await completedImageJob();
  injectJob(manager, source);
  await assert.rejects(
    manager.resolveImageReferences({ reference_images: [{ generation_id: source.generationId, index: 7 }] }),
    /REFERENCE_INDEX_OUT_OF_RANGE/,
  );
});

test("generation_id reference reports expired or purged generation", async () => {
  const manager = managerWithJobs();
  const source = await completedImageJob();
  await purgeGeneration(source);
  await assert.rejects(
    manager.resolveImageReferences({ reference_images: [{ generation_id: source.generationId, index: 0 }] }),
    /REFERENCE_GENERATION_EXPIRED/,
  );
});

test("generation_id reference rejects a video generation", async () => {
  const manager = managerWithJobs();
  const source = jobFixture({ kind: "video", status: "COMPLETED", outputs: [] });
  injectJob(manager, source);
  await assert.rejects(
    manager.resolveImageReferences({ reference_images: [{ generation_id: source.generationId, index: 0 }] }),
    /REFERENCE_IS_VIDEO/,
  );
});

test("include_base64=false payload is compact and always has a downloadUrl", async () => {
  const source = await completedImageJob();
  const payload = await outputPayload(source.outputs!, "https://mcp.example/media-service", false);
  assert.equal(payload[0].base64, undefined);
  assert.match(String(payload[0].downloadUrl), /^https:\/\/mcp\.example\/media-service\/media\//);
  assert.equal(payload[0].sha256, source.outputs![0].sha256);
});

test("completed generation metadata survives a disk round-trip", async () => {
  const source = await completedImageJob();
  await persistCompletedJob(source);
  const restored = await loadPersistedJob(source.generationId);
  assert.equal(restored?.status, "COMPLETED");
  assert.equal(restored?.outputs?.[0].sha256, source.outputs?.[0].sha256);
  assert.equal(restored?.outputs?.[0].index, 0);
});

function managerWithJobs(): JobManager {
  return new JobManager({} as never);
}

function injectJob(manager: JobManager, job: GenerationJob): void {
  (manager as unknown as { jobs: Map<string, GenerationJob> }).jobs.set(job.generationId, job);
}

async function completedImageJob(): Promise<GenerationJob> {
  const generationId = randomUUID();
  const output = await storeBase64(generationId, 0, tinyPng(), "image/png");
  return jobFixture({ generationId, status: "COMPLETED", outputs: [output] });
}

function jobFixture(overrides: Partial<GenerationJob> = {}): GenerationJob {
  const now = new Date().toISOString();
  return {
    generationId: randomUUID(),
    kind: "image",
    model: "gemini-2.5-flash-image",
    canonicalModel: "gemini-2.5-flash-image",
    arguments: {},
    estimatedCostUsd: 0.039,
    status: "QUEUING",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

function tinyPng(): string {
  return Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");
}

test("accepts {url} reference images and rejects malformed ones", () => {
  const model = resolveModel("nano-banana-2", "image");
  const args = normalizeArguments(model, [
    { name: "prompt", value: "Continue this visual style" },
    { name: "reference_images", value: [{ url: "https://example.com/ref.png" }] },
  ]);
  assert.deepEqual(args.reference_images, [{ url: "https://example.com/ref.png" }]);
  assert.throws(() => normalizeArguments(model, [
    { name: "prompt", value: "x" },
    { name: "reference_images", value: [{ url: "https://example.com/ref.png", base64: "AAAA" }] },
  ]), /exactly \{url/);
  assert.throws(() => normalizeArguments(model, [
    { name: "prompt", value: "x" },
    { name: "reference_images", value: [{ url: "file:///etc/passwd" }] },
  ]), /exactly \{url/);
});

test("resolves a {url} reference by downloading it server-side", async () => {
  const manager = managerWithJobs();
  const png = Buffer.from(tinyPng(), "base64");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(new Uint8Array(png), { status: 200 })) as typeof fetch;
  try {
    const resolved = await manager.resolveImageReferences({ reference_images: [{ url: "https://example.com/ref.png" }] });
    assert.deepEqual(resolved.reference_images, [{ base64: png.toString("base64"), mime_type: "image/png" }]);
    globalThis.fetch = (async () => new Response("<html>", { status: 200 })) as typeof fetch;
    await assert.rejects(manager.resolveImageReferences({ reference_images: [{ url: "https://example.com/x" }] }), /INVALID_REFERENCE_URL/);
    await assert.rejects(manager.resolveImageReferences({ reference_images: [{ url: "http://example.com/x.png" }] }), /only https/);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("image-to-video: first/last frame and asset references are validated and sent to the Interactions API", async () => {
  const { videoRequest, findVideos } = await import("../src/provider.js");
  const model = resolveModel("veo-3.1", "video");
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).toString("base64");
  const args = normalizeArguments(model, [
    { name: "prompt", value: "The slide comes alive" },
    { name: "aspect_ratio", value: "9:16" },
    { name: "first_frame", value: { url: "https://example.com/slide.png" } as any },
    { name: "last_frame", value: [{ base64: png, mime_type: "image/png" }] as any },
    { name: "negative_prompt", value: "text, watermark" },
    { name: "seed", value: 7 },
  ]);
  assert.deepEqual(args.first_frame, { url: "https://example.com/slide.png" });
  assert.deepEqual(args.last_frame, { base64: png, mime_type: "image/png" });

  const request = videoRequest({ canonicalModel: "gemini-omni-1.2-flash", arguments: { ...args, first_frame: { base64: png, mime_type: "image/png" } } } as GenerationJob) as any;
  assert.equal(request.model, "gemini-omni-1.2-flash");
  assert.equal(request.background, true);
  assert.deepEqual(request.response_format, { type: "video", aspect_ratio: "9:16", resolution: "720p", duration: "8s", delivery: "inline" });
  assert.deepEqual(request.generation_config, { video_config: { task: "image_to_video" }, seed: 7 });
  assert.equal(request.input.length, 3);
  assert.match(request.input[0].text, /The slide comes alive[\s\S]*final frame[\s\S]*must not contain: text, watermark/);
  assert.deepEqual(request.input[1], { type: "image", data: png, mime_type: "image/png" });

  const assets = videoRequest({ canonicalModel: "m", arguments: { prompt: "p", aspect_ratio: "16:9", duration_seconds: 6, resolution: "720p", reference_images: [{ base64: png, mime_type: "image/png" }] } } as unknown as GenerationJob) as any;
  assert.equal(assets.generation_config.video_config.task, "reference_to_video");
  assert.equal(assets.response_format.duration, "6s");
  assert.deepEqual(assets.input[1], { type: "image", data: png, mime_type: "image/png" });

  const text = videoRequest({ canonicalModel: "m", arguments: { prompt: "p", aspect_ratio: "16:9", duration_seconds: 8, resolution: "720p" } } as unknown as GenerationJob) as any;
  assert.equal(text.generation_config.video_config.task, "text_to_video");
  assert.equal(text.input.length, 1);

  assert.deepEqual(findVideos({ steps: [{ type: "thought" }, { type: "model_output", content: [{ type: "text", text: "ok" }, { type: "video", data: "AAA", mime_type: "video/mp4" }] }] }), [{ type: "video", data: "AAA", mime_type: "video/mp4" }]);
  assert.deepEqual(findVideos({ output_video: { type: "video", uri: "https://x/v.mp4" } }), [{ type: "video", uri: "https://x/v.mp4" }]);
  assert.deepEqual(findVideos({ steps: [] }), []);

  assert.throws(() => normalizeArguments(model, [{ name: "prompt", value: "x" }, { name: "last_frame", value: { url: "https://e.com/a.png" } as any }]), /requires 'first_frame'/);
  assert.throws(() => normalizeArguments(model, [
    { name: "prompt", value: "x" },
    { name: "first_frame", value: { url: "https://e.com/a.png" } as any },
    { name: "reference_images", value: [{ url: "https://e.com/b.png" }] as any },
  ]), /not both/);
  assert.throws(() => normalizeArguments(model, [{ name: "prompt", value: "x" }, { name: "reference_images", value: [1, 2, 3, 4].map(() => ({ url: "https://e.com/b.png" })) as any }]), /between 1 and 3/);
});

test("first_frame from a retained image generation resolves to inline bytes", async () => {
  const manager = new JobManager();
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9]);
  const source: GenerationJob = {
    generationId: randomUUID(), kind: "image", model: "gemini-3.1-flash-image", canonicalModel: "gemini-3.1-flash-image",
    arguments: { prompt: "x" }, estimatedCostUsd: 0, status: "COMPLETED", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
  source.outputs = [await storeBase64(source.generationId, 0, png.toString("base64"), "image/png")];
  (manager as any).jobs.set(source.generationId, source);
  const resolved = await manager.resolveImageReferences({ first_frame: { generation_id: source.generationId, index: 0 } });
  assert.deepEqual(resolved.first_frame, { base64: png.toString("base64"), mime_type: "image/png" });
  await assert.rejects(manager.resolveImageReferences({ last_frame: { generation_id: randomUUID(), index: 0 } }), /last_frame\[0\]/);
});
