import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import type { z } from "zod";
import { config } from "./config.ts";

type Beta = Anthropic.Beta.Messages.MessageCreateParamsNonStreaming;
type Create = (params: Beta) => Promise<Anthropic.Beta.Messages.BetaMessage>;

let client: Anthropic | undefined;
// Someone is waiting on the phone: fail fast rather than hang.
const real: Create = (params) => (client ??= new Anthropic({ timeout: 25_000, maxRetries: 1 })).beta.messages.create(params);
let create: Create = real;
/** Tests replace the model with a script. */
export const setModel = (fake: Create | null) => { create = fake ?? real; };

const base = () => ({
  model: config.model,
  output_config: { effort: "low" as const },
  // If a safety check declines a turn, another Claude model answers it instead. Haiku does not support this.
  ...(/haiku/.test(config.model) ? {} : { betas: ["server-side-fallback-2026-07-01" as const], fallbacks: "default" as const }),
});

export const converse = (system: string, tools: Anthropic.Beta.Messages.BetaToolUnion[], messages: Anthropic.Beta.Messages.BetaMessageParam[]) =>
  create({ ...base(), max_tokens: 4000, cache_control: { type: "ephemeral" }, system, tools, messages });

export async function extract<T>(schema: z.ZodType<T>, system: string, content: string): Promise<T> {
  const b = base();
  const res = await create({
    ...b, max_tokens: 8000, system, messages: [{ role: "user", content }],
    output_config: { ...b.output_config, format: betaZodOutputFormat(schema) },
  });
  if (res.stop_reason !== "end_turn") throw new Error(`Claude gave no usable answer (${res.stop_reason})`);
  return schema.parse(JSON.parse(res.content.map((c) => (c.type === "text" ? c.text : "")).join("")));
}
