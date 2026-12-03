import { z } from "zod";

const Usage = z.object({ prompt_tokens: z.number().int().nonnegative(), completion_tokens: z.number().int().nonnegative() });
const Chunk = z.looseObject({
  choices: z.array(z.looseObject({ delta: z.looseObject({ content: z.string().nullish() }).optional() })).optional(),
  usage: Usage.nullish(),
  // Groq reports usage here instead of in `usage`.
  x_groq: z.looseObject({ usage: Usage.optional() }).optional(),
});

/** Splits a text stream into complete server-sent events (each ending in a blank line). */
export class SseSplitter {
  private buffer = "";

  push(text: string): string[] {
    this.buffer += text.replace(/\r\n/g, "\n");
    const events: string[] = [];
    let i: number;
    while ((i = this.buffer.indexOf("\n\n")) !== -1) {
      events.push(this.buffer.slice(0, i + 2));
      this.buffer = this.buffer.slice(i + 2);
    }
    return events;
  }
}

export interface ChunkInfo {
  text: string;
  usage?: { input: number; output: number };
}

/** Reads the content delta and any token usage from one OpenAI-style stream event; malformed events read as empty. */
export function parseEvent(event: string): ChunkInfo {
  const data = event
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .join("\n");
  if (!data || data === "[DONE]") return { text: "" };
  let json: unknown;
  try {
    json = JSON.parse(data);
  } catch {
    return { text: "" };
  }
  const chunk = Chunk.safeParse(json);
  if (!chunk.success) return { text: "" };
  const text = (chunk.data.choices ?? []).map((c) => c.delta?.content ?? "").join("");
  const usage = chunk.data.usage ?? chunk.data.x_groq?.usage;
  return usage ? { text, usage: { input: usage.prompt_tokens, output: usage.completion_tokens } } : { text };
}
