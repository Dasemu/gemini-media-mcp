import type { McpServer, ServerContext } from "@modelcontextprotocol/server";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fromJsonSchema, ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import { callDeclares, downloadResult, downloadTargets, fileArgumentSchema, type FileArgument, FileTransferRefusal, InvalidRequestState, notDeliveredResult, type UploadStaging } from "./file-transfer.js";
import { normalizeArguments } from "./arguments.js";
import { MODEL_CATALOG, PRICING_REFERENCE_DATE, resolveModel } from "./catalog.js";
import { JobManager } from "./jobs.js";
import { loadPersistedJob, maxInlineBytes, outputExists, outputPayload, persistCompletedJob, storeBase64 } from "./media.js";
import { publicMediaSigningConfigured, publicMediaTtlSeconds } from "./public-media.js";

const taskTraceIdSchema = z.string().uuid().optional().describe("Optional UUID used to group related calls.");
const inlineReferenceImageSchema = z.object({
  base64: z.string().min(1).describe("Raw standard base64 from query_tasks outputs[].base64; a data URI is also accepted."),
  mime_type: z.enum(["image/png", "image/jpeg", "image/webp"]),
}).strict();
const generationReferenceImageSchema = z.object({
  generation_id: z.string().uuid().describe("generationId of a completed image generation retained by this server."),
  index: z.number().int().nonnegative().default(0).describe("Zero-based output index; defaults to 0."),
}).strict();
const urlReferenceImageSchema = z.object({
  url: z.string().url().describe("Public https URL of a PNG, JPEG or WebP image, e.g. the publicUrl returned by another image server. Preferred over base64."),
}).strict();
const referenceImageSchema = z.union([urlReferenceImageSchema, inlineReferenceImageSchema, generationReferenceImageSchema]);
const argumentsSchema = z.array(z.object({
  name: z.string().min(1),
  value: z.union([z.string(), z.number(), z.boolean(), z.array(referenceImageSchema), referenceImageSchema]),
})).describe("Kling-compatible name/value argument list.");
const videoOverlaySchema = z.object({
  text: z.string().trim().min(1).max(240).describe("Card text; never logged."),
  kicker: z.string().trim().min(1).max(40).optional().describe("Optional uppercase label displayed above the text."),
  style: z.enum(["normal", "cta"]).default("normal"),
  start_time: z.number().finite().min(0).max(600).describe("Seconds from the start of the base video."),
  duration: z.number().finite().min(0.5).max(60).describe("Seconds the card remains visible, including 250ms fades."),
}).strict();

const maxReferenceUploadBytes = Math.floor((Number(process.env.MAX_REFERENCE_UPLOAD_MB) || 20) * 1024 * 1024);
const uploadedFileInput = fromJsonSchema<{ file: FileArgument }>({
  type: "object",
  properties: { file: fileArgumentSchema({ accept: ["image/png", "image/jpeg"], maxSize: maxReferenceUploadBytes, description: `A PNG or JPEG of up to ${Math.floor(maxReferenceUploadBytes / 1024 / 1024)} MiB.` }) },
  required: ["file"],
} as never);

function defineTool(server: McpServer, name: string, description: string, shape: z.ZodRawShape, callback: (args: any, ctx: ServerContext) => unknown): void {
  server.registerTool(name, { description, inputSchema: z.object(shape) }, callback as never);
}

export function registerTools(server: McpServer, jobs: JobManager, staging: UploadStaging): void {
  const retentionHours = Number(process.env.MEDIA_RETENTION_HOURS) || 168;
  defineTool(server, "who_am_i", "List available Google image/video models, accepted arguments and current cost estimates.", {
    taskTraceId: taskTraceIdSchema,
  }, async ({ taskTraceId }) => jsonResult({
    service: "Gemini Veo Media MCP",
    taskTraceId,
    backend: "Gemini Developer API",
    authentication: { googleCredentialsConfigured: Boolean(process.env.GEMINI_API_KEY), credentialsExposed: false },
    pricingReferenceDate: PRICING_REFERENCE_DATE,
    costCaveat: "Estimates cover output image/video pricing only; prompt input tokens and optional grounding charges are excluded.",
    resultDelivery: {
      inlineBase64AggregateLimitBytes: maxInlineBytes,
      inlineBase64AggregateLimitMiB: maxInlineBytes / 1024 / 1024,
      oversizedAlternative: "Protected same-domain downloadUrl; use the same connector HTTP Basic credentials.",
      recommendedDelivery: "publicUrl is an HMAC-signed same-domain URL that Meta can fetch directly without credentials.",
      publicUrl: { configured: publicMediaSigningConfigured(), ttlSeconds: publicMediaTtlSeconds(), authentication: "expiring HMAC signature in query string" },
      queryTasksArguments: [
        { name: "generationId", required: true, format: "uuid" },
        { name: "taskTraceId", required: false, format: "uuid" },
        { name: "include_base64", required: false, allowedValues: [true, false], default: false, description: "Default false: compact outputs include publicUrl and protected downloadUrl. Set true only when inline bytes are explicitly required." },
      ],
    },
    generationRetention: {
      ttlHours: retentionHours,
      ttlDays: retentionHours / 24,
      storage: "disk manifests and media indexed by generationId",
      behaviorAfterExpiry: "References fail with REFERENCE_GENERATION_EXPIRED while the purge tombstone is retained.",
    },
    referenceImages: {
      argumentName: "reference_images",
      variants: [
        { format: '{generation_id:uuid,index?:integer=0}', recommended: true, description: "Reuses a retained completed image entirely server-side; no base64 enters the client context." },
        { format: '{url:string}', recommended: true, description: "Downloads a public https PNG/JPEG/WebP (e.g. another server's signed publicUrl) server-side; no base64 enters the client context." },
        { format: '{base64:string,mime_type:"image/png"|"image/jpeg"|"image/webp"}', recommended: false, description: "Backward-compatible inline image input." },
      ],
      mixingAllowed: true,
      modelLimits: { "gemini-2.5-flash-image": 3, "gemini-3-pro-image": 14, "gemini-3.1-flash-image": 14, "gemini-3.1-flash-lite-image": 14 },
    },
    videoComposition: {
      tool: "compose_video_overlay",
      backend: "local Pillow + ffmpeg; no Google generation call and no media crosses the client context",
      asynchronous: true,
      baseRequirements: { kind: "video", status: "COMPLETED", mimeType: "video/mp4", aspectRatio: "9:16", retainedByThisServer: true },
      overlayArguments: [
        { name: "text", required: true, maximumCharacters: 240 },
        { name: "kicker", required: false, maximumCharacters: 40 },
        { name: "style", required: false, allowedValues: ["normal", "cta"], default: "normal" },
        { name: "start_time", required: true, unit: "seconds", minimum: 0 },
        { name: "duration", required: true, unit: "seconds", minimum: 0.5, maximum: 60 },
      ],
      overlayCount: { minimum: 1, maximum: 10 },
      output: "A new retained generationId polled through query_tasks; use outputs[].publicUrl directly in SocialMCP publish_post.",
    },
    models: {
      image: MODEL_CATALOG.filter((model) => model.type === "image"),
      video: MODEL_CATALOG.filter((model) => model.type === "video"),
    },
  }));

  defineTool(server, "generate_image", "Queue a Gemini image generation job and return immediately.", {
    model: z.string().min(1), arguments: argumentsSchema, taskTraceId: taskTraceIdSchema,
  }, async ({ model, arguments: inputArguments, taskTraceId }) => {
    const spec = resolveModel(model, "image");
    const args = await jobs.resolveImageReferences(normalizeArguments(spec, inputArguments));
    const job = jobs.submit("image", model, args, taskTraceId);
    return jsonResult(submitPayload(job));
  });

  defineTool(server, "generate_video", "Queue a video generation job (Gemini Omni Flash; veo-3.1* names are accepted as aliases) and return immediately. Pass first_frame (and optionally last_frame) to animate an existing image, e.g. a carousel slide or a generated image, or up to 3 reference_images to keep a person, product or style consistent.", {
    model: z.string().min(1), arguments: argumentsSchema, taskTraceId: taskTraceIdSchema,
  }, async ({ model, arguments: inputArguments, taskTraceId }) => {
    const spec = resolveModel(model, "video");
    const args = await jobs.resolveImageReferences(normalizeArguments(spec, inputArguments));
    const job = jobs.submit("video", model, args, taskTraceId);
    return jsonResult(submitPayload(job));
  });

  defineTool(server, "compose_video_overlay", "Queue a local Pillow/ffmpeg composition over a retained completed 9:16 video. Returns a new generationId immediately; poll it with query_tasks and publish outputs[].publicUrl directly.", {
    base_generation_id: z.string().uuid().describe("generationId of a retained COMPLETED video/mp4 from this server."),
    overlays: z.array(videoOverlaySchema).min(1).max(10),
    taskTraceId: taskTraceIdSchema,
  }, async ({ base_generation_id, overlays, taskTraceId }) => {
    const job = await jobs.submitComposition(base_generation_id, overlays, taskTraceId);
    return jsonResult(submitPayload(job));
  });

  defineTool(server, "query_tasks", "Poll either an image or video generation job. Compact output is the default and includes an expiring publicUrl that can be passed directly to SocialMCP publish_post.", {
    generationId: z.string().uuid(),
    taskTraceId: taskTraceIdSchema,
    include_base64: z.boolean().default(false).describe("Default false. Outputs include publicUrl and omit base64. Set true only for explicit inline delivery."),
  }, async ({ generationId, taskTraceId, include_base64 }) => {
    let job = jobs.get(generationId);
    if (!job) return jsonResult({ generationId, status: "FAILED", error: { code: "JOB_NOT_FOUND", message: "Unknown or expired generationId", retryable: false } }, true);
    if (taskTraceId && job.taskTraceId && taskTraceId !== job.taskTraceId) {
      return jsonResult({ generationId, status: "FAILED", error: { code: "TRACE_ID_MISMATCH", message: "taskTraceId does not match this generation", retryable: false } }, true);
    }
    job = await jobs.refresh(job);
    const payload: Record<string, unknown> = {
      generationId: job.generationId, taskTraceId: job.taskTraceId, status: job.status, type: job.kind, model: job.model,
      estimatedCostUsd: job.estimatedCostUsd, createdAt: job.createdAt, startedAt: job.startedAt, completedAt: job.completedAt,
    };
    if (job.status === "FAILED") payload.error = job.error;
    if (job.status === "COMPLETED" && job.outputs) {
      const allPresent = (await Promise.all(job.outputs.map(outputExists))).every(Boolean);
      if (!allPresent) return jsonResult({ ...payload, status: "FAILED", error: { code: "MEDIA_EXPIRED", message: "Generated media is no longer available", retryable: false } }, true);
      payload.outputs = await outputPayload(job.outputs, process.env.PUBLIC_BASE_URL || "http://127.0.0.1:8087", include_base64);
    }
    return jsonResult(payload, job.status === "FAILED");
  });

  defineTool(server, "get_file", "Hand a completed generation's file(s) to the client as a file download (MCP file transfers extension). Use after query_tasks reports COMPLETED. Clients without file download support get a message pointing to outputs[].publicUrl instead.", {
    generationId: z.string().uuid(),
    index: z.number().int().min(0).optional().describe("Zero-based output index; omit to download every output (max 10)."),
    taskTraceId: taskTraceIdSchema,
  }, async ({ generationId, index, taskTraceId }, extra) => {
    const job = jobs.get(generationId) ?? await loadPersistedJob(generationId);
    if (!job) return jsonResult({ generationId, status: "FAILED", error: { code: "JOB_NOT_FOUND", message: "Unknown or expired generationId", retryable: false } }, true);
    if (taskTraceId && job.taskTraceId && taskTraceId !== job.taskTraceId) {
      return jsonResult({ generationId, status: "FAILED", error: { code: "TRACE_ID_MISMATCH", message: "taskTraceId does not match this generation", retryable: false } }, true);
    }
    if (job.status !== "COMPLETED" || !job.outputs) {
      return jsonResult({ generationId, status: job.status, error: { code: "NOT_COMPLETED", message: "The generation has no files yet; poll query_tasks until COMPLETED", retryable: true } }, true);
    }
    const selected = index === undefined ? job.outputs : job.outputs.filter((output) => output.index === index);
    if (selected.length === 0) return jsonResult({ generationId, status: "FAILED", error: { code: "OUTPUT_NOT_FOUND", message: `No output with index ${index}`, retryable: false } }, true);
    if (!(await Promise.all(selected.map(outputExists))).every(Boolean)) {
      return jsonResult({ generationId, status: "FAILED", error: { code: "MEDIA_EXPIRED", message: "Generated media is no longer available", retryable: false } }, true);
    }
    if (!callDeclares(extra, "download")) return notDeliveredResult(generationId);
    return downloadResult(downloadTargets(selected, process.env.PUBLIC_BASE_URL || "http://127.0.0.1:8087", generationId.slice(0, 8)));
  });

  async function keepUploadedImage(staged: string, mimeType: string) {
    const generationId = randomUUID();
    const output = await storeBase64(generationId, 0, (await readFile(staged)).toString("base64"), mimeType);
    if (output.mimeType !== "image/png" && output.mimeType !== "image/jpeg") {
      await import("node:fs/promises").then((fs) => fs.unlink(output.path)).catch(() => undefined);
      return jsonResult({ status: "FAILED", error: { code: "UNSUPPORTED_IMAGE", message: "Only PNG and JPEG images are accepted", retryable: false } }, true);
    }
    const now = new Date().toISOString();
    await persistCompletedJob({ generationId, kind: "image", model: "uploaded", canonicalModel: "uploaded", arguments: {}, estimatedCostUsd: 0, status: "COMPLETED", createdAt: now, startedAt: now, completedAt: now, updatedAt: now, outputs: [output] });
    return jsonResult({ generationId, status: "COMPLETED", reference: { generation_id: generationId, index: 0 }, mimeType: output.mimeType, sizeBytes: output.sizeBytes, retentionHours });
  }

  defineTool(server, "create_upload_url", "Get a one-shot URL (valid for an hour, up to MAX_REFERENCE_UPLOAD_MB) to which a local PNG/JPEG is sent with a plain HTTP PUT, e.g. `curl -sf -X PUT --data-binary @ref.png '<upload_url>'`, without passing the bytes through the chat. Then call claim_uploaded_image with the returned upload_id. Works with any client that can run curl; no MCP file transfer support or connector approval needed.", {}, async () => {
    try { return jsonResult(await staging.reserveUpload(maxReferenceUploadBytes)); } catch (error) { return jsonResult({ status: "FAILED", error: { code: "UPLOAD_UNAVAILABLE", message: error instanceof Error ? error.message : String(error), retryable: false } }, true); }
  });

  defineTool(server, "claim_uploaded_image", "Keep the image PUT to a create_upload_url URL as a retained image generation, so it can be used as a reference: pass {generation_id, index: 0} from the result in generate_image/generate_video reference_images, first_frame or last_frame. PNG or JPEG only.", {
    upload_id: z.string().min(32).max(128),
  }, async ({ upload_id }) => {
    try {
      const staged = await staging.takeUpload(upload_id);
      try { return await keepUploadedImage(staged, "application/octet-stream"); } finally { await staging.discard(staged); }
    } catch (error) {
      if (error instanceof FileTransferRefusal) return jsonResult({ status: "FAILED", error: { code: "UPLOAD_REFUSED", message: error.message, retryable: false } }, true);
      throw error;
    }
  });

  server.registerTool("upload_reference_image", { inputSchema: uploadedFileInput, annotations: { title: "Upload a reference image", readOnlyHint: false, destructiveHint: true }, description: "Receive an image the user attached in Claude (MCP file upload) and keep it as a retained image generation, so it can be used as a reference: pass {generation_id, index: 0} from the result in generate_image/generate_video reference_images, first_frame or last_frame. PNG or JPEG only. Needs a client with file upload support; otherwise pass {url} or {base64} references directly." }, (async ({ file }: { file: FileArgument }, ctx: ServerContext) => {
    try {
      const state = ctx.mcpReq.requestState<string>();
      if (state === undefined) {
        const pending = await staging.requestUpload(ctx, "upload_reference_image", { file }, file, { maxSize: maxReferenceUploadBytes, accept: ["image/png", "image/jpeg"] });
        if (pending) return pending;
        return jsonResult({ status: "FAILED", error: { code: "EMPTY_FILE", message: "The file is empty", retryable: false } }, true);
      }
      const staged = await staging.finishUpload("upload_reference_image", { file }, state);
      try {
        return await keepUploadedImage(staged, file.mimeType);
      } finally {
        await staging.discard(staged);
      }
    } catch (error) {
      if (error instanceof InvalidRequestState) throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid or expired requestState");
      if (error instanceof FileTransferRefusal) return jsonResult({ status: "FAILED", error: { code: "UPLOAD_REFUSED", message: error.message, retryable: false } }, true);
      throw error;
    }
  }) as never);

  defineTool(server, "get_usage", "Return process-local estimated generation usage; Google does not expose remaining billing quota here.", {
    taskTraceId: taskTraceIdSchema,
  }, async ({ taskTraceId }) => jsonResult({ taskTraceId, ...jobs.usage(), pricingReferenceDate: PRICING_REFERENCE_DATE }));
}

function submitPayload(job: ReturnType<JobManager["submit"]>): Record<string, unknown> {
  return { generationId: job.generationId, status: "QUEUING", model: job.model, estimatedCostUsd: job.estimatedCostUsd, creditsConsumed_o_costEstimado: { amount: job.estimatedCostUsd, currency: "USD", kind: "estimate" } };
}

function jsonResult(payload: Record<string, unknown>, isError = false): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], ...(isError ? { isError: true } : {}) };
}
