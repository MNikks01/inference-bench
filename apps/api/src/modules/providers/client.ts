import type { Provider } from "./catalog.js";
import { parseEvent, SseSplitter } from "./sse.js";

export interface Completion {
  output: string;
  latencyMs: number;
  /** Time to the first content token. */
  ttftMs: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
}

/** A failed provider call. Rate limits, 5xx, timeouts and network errors are worth retrying; other 4xx are not. */
export class ProviderError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
  }
}

const MAX_OUTPUT_CHARS = 4000;

/**
 * Streams one chat completion and measures it. Streaming gives time to first token, and
 * stream_options.include_usage asks for exact token counts in the last chunk.
 */
export async function complete(
  provider: Provider,
  model: string,
  input: string,
  opts: { timeoutMs: number; maxTokens: number; fetchFn?: typeof fetch },
): Promise<Completion> {
  const fetchFn = opts.fetchFn ?? fetch;
  const started = performance.now();
  let res: Response;
  try {
    res = await fetchFn(`${provider.baseUrl}/chat/completions`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(opts.timeoutMs),
      headers: { authorization: `Bearer ${provider.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model,
        messages: [{ role: "user", content: input }],
        max_tokens: opts.maxTokens,
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
  } catch (err) {
    throw new ProviderError(isTimeout(err) ? "timeout" : "network error", true);
  }
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    throw new ProviderError(`HTTP ${res.status}`, res.status === 429 || res.status >= 500);
  }

  const splitter = new SseSplitter();
  const decoder = new TextDecoder();
  let output = "";
  let ttftMs: number | null = null;
  let usage: { input: number; output: number } | undefined;
  try {
    for await (const bytes of res.body) {
      for (const event of splitter.push(decoder.decode(bytes, { stream: true }))) {
        const chunk = parseEvent(event);
        if (chunk.text) {
          ttftMs ??= Math.round(performance.now() - started);
          if (output.length < MAX_OUTPUT_CHARS) output += chunk.text;
        }
        usage = chunk.usage ?? usage;
      }
    }
  } catch (err) {
    throw new ProviderError(isTimeout(err) ? "timeout" : "stream interrupted", true);
  }
  return {
    output: output.slice(0, MAX_OUTPUT_CHARS),
    latencyMs: Math.round(performance.now() - started),
    ttftMs,
    inputTokens: usage?.input ?? null,
    outputTokens: usage?.output ?? null,
  };
}

const isTimeout = (err: unknown) => err instanceof DOMException && (err.name === "TimeoutError" || err.name === "AbortError");
