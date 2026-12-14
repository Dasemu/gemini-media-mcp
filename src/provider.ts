import { GoogleGenAI } from "@google/genai";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { mediaDir, registerDownloaded, removeOutputs, storeBase64 } from "./media.js";
import { withRetry } from "./retry.js";
import type { GenerationJob, StoredOutput } from "./types.js";

export class GoogleMediaProvider {
  private readonly client: GoogleGenAI;

  constructor(apiKey = process.env.GEMINI_API_KEY) {
    this.client = new GoogleGenAI({ apiKey: apiKey || "missing-gemini-api-key" });
  }

  async generateImages(job: GenerationJob): Promise<StoredOutput[]> {
    this.assertConfigured();
    const count = Number(job.arguments.image_count ?? 1);
    const outputs: StoredOutput[] = [];

    try {
      for (let index = 0; index < count; index += 1) {
        const references = (job.arguments.reference_images as Array<{ base64: string; mime_type: string }> | undefined) ?? [];
        const response: any = await withRetry("generate_image", () => this.client.models.generateContent({
          model: job.canonicalModel,
          contents: [{
            role: "user",
            parts: [
              ...references.map((reference) => ({ inlineData: { data: reference.base64, mimeType: reference.mime_type } })),
              { text: String(job.arguments.prompt) },
            ],
          }],
          config: {
            responseModalities: ["IMAGE"],
            imageConfig: {
              aspectRatio: String(job.arguments.aspect_ratio),
              ...(job.canonicalModel !== "gemini-2.5-flash-image" ? { imageSize: String(job.arguments.resolution) } : {}),
            },
          },
        }));

        const parts = response?.candidates?.flatMap((candidate: any) => candidate?.content?.parts ?? []) ?? [];
        const imagePart = parts.find((part: any) => part?.inlineData?.data);
        if (!imagePart?.inlineData?.data) {
          const reason = response?.promptFeedback?.blockReason || response?.candidates?.[0]?.finishReason;
          throw new Error(reason ? `Image generation produced no image (${reason})` : "Image generation produced no image");
        }
        outputs.push(await storeBase64(job.generationId, index, imagePart.inlineData.data, imagePart.inlineData.mimeType || "image/png"));
      }
      return outputs;
    } catch (error) {
      await removeOutputs(outputs);
      throw error;
    }
  }

  // Video runs on Gemini Omni Flash through the Interactions API: the Veo 3.1
  // preview models were shut down on the Gemini API on 2026-10-22.
  async submitVideo(job: GenerationJob): Promise<unknown> {
    this.assertConfigured();
    const interaction: any = await withRetry("submit_video", () => (this.client as any).interactions.create(videoRequest(job)));
    if (!interaction?.id) throw new Error("Video generation was not accepted (no interaction id)");
    return { interactionId: interaction.id };
  }

  async pollVideo(job: GenerationJob): Promise<{ done: boolean; operation: unknown; outputs?: StoredOutput[] }> {
    this.assertConfigured();
    const interactionId = (job.operation as { interactionId?: string } | undefined)?.interactionId;
    if (!interactionId) return { done: false, operation: job.operation };
    const interaction: any = await withRetry("poll_video", () => (this.client as any).interactions.get(interactionId));
    const status = String(interaction?.status ?? "");
    if (PENDING_STATUSES.has(status)) return { done: false, operation: job.operation };
    if (status !== "completed") {
      const detail = interaction?.errors?.[0]?.message || interaction?.output_text;
      throw new Error(`Video generation ${status || "failed"}${detail ? `: ${detail}` : ""}`);
    }

    const videos = findVideos(interaction);
    if (videos.length === 0) throw new Error("Video generation completed without a video");
    const outputs: StoredOutput[] = [];
    try {
      for (let index = 0; index < videos.length; index += 1) {
        const video = videos[index];
        const mimeType = video.mime_type || "video/mp4";
        if (video.data) {
          outputs.push(await storeBase64(job.generationId, index, video.data, mimeType));
          continue;
        }
        if (!video.uri) throw new Error("Video generation returned an invalid video reference");
        const tempPath = path.join(mediaDir, `${job.generationId}-${index}.download`);
        await withRetry("download_video", () => downloadVideo(video.uri as string, tempPath));
        outputs.push(await registerDownloaded(job.generationId, index, tempPath, mimeType));
      }
    } catch (error) {
      await removeOutputs(outputs);
      throw error;
    }
    return { done: true, operation: job.operation, outputs };
  }

  private assertConfigured(): void {
    if (!process.env.GEMINI_API_KEY) throw new Error("GEMINI_API_KEY is not configured on the MCP server");
  }
}

type InlineImage = { base64: string; mime_type: string };
type VideoBlock = { type?: string; data?: string; uri?: string; mime_type?: string };

const PENDING_STATUSES = new Set(["queued", "in_progress", "idle", ""]);

function imageInput(reference: unknown): Record<string, unknown> {
  const image = reference as InlineImage;
  return { type: "image", data: image.base64, mime_type: image.mime_type };
}

// Collects video blocks from the interaction: the SDK's output_video shortcut or the model output steps.
export function findVideos(interaction: any): VideoBlock[] {
  const fromSteps = (interaction?.steps ?? [])
    .flatMap((step: any) => (step?.type === "model_output" ? step?.content ?? [] : []))
    .filter((block: VideoBlock) => block?.type === "video" && (block.data || block.uri));
  if (fromSteps.length) return fromSteps;
  const single = interaction?.output_video as VideoBlock | undefined;
  return single && (single.data || single.uri) ? [single] : [];
}

async function downloadVideo(uri: string, destination: string): Promise<void> {
  const response = await fetch(uri, { headers: { "x-goog-api-key": process.env.GEMINI_API_KEY ?? "" } });
  if (!response.ok) {
    const error = new Error(`Video download failed with HTTP ${response.status}`) as Error & { status?: number };
    error.status = response.status;
    throw error;
  }
  await writeFile(destination, Buffer.from(await response.arrayBuffer()));
}

// Builds the Gemini Omni request: text-to-video, image-to-video (first_frame, optional last_frame)
// or asset references (reference_images).
export function videoRequest(job: GenerationJob): Record<string, unknown> {
  const args = job.arguments;
  const references = (args.reference_images as InlineImage[] | undefined) ?? [];
  let prompt = String(args.prompt);
  if (args.last_frame) prompt += "\n\nThe first image is the opening frame and the second image is the final frame of the video.";
  if (references.length) prompt += "\n\nKeep the look of the people, products or logos in the reference images consistent throughout the video.";
  if (args.negative_prompt) prompt += `\n\nThe video must not contain: ${String(args.negative_prompt)}.`;

  const images = args.first_frame
    ? [args.first_frame, ...(args.last_frame ? [args.last_frame] : [])]
    : references;
  const task = args.first_frame ? "image_to_video" : references.length ? "reference_to_video" : "text_to_video";

  return {
    model: job.canonicalModel,
    input: [{ type: "text", text: prompt }, ...images.map(imageInput)],
    response_format: {
      type: "video",
      aspect_ratio: String(args.aspect_ratio),
      resolution: String(args.resolution),
      duration: `${Number(args.duration_seconds)}s`,
      delivery: "inline",
    },
    generation_config: {
      video_config: { task },
      ...(args.seed !== undefined ? { seed: Number(args.seed) } : {}),
    },
    background: true,
  };
}
