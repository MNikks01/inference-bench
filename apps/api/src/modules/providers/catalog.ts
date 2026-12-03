import type { Config } from "../../config.js";

export interface Provider {
  name: string;
  baseUrl: string;
  apiKey: string;
}

/** OpenAI-compatible chat completion endpoints; every supported provider speaks the same wire format. */
const KNOWN = [
  { name: "together", baseUrl: "https://api.together.xyz/v1", key: "TOGETHER_API_KEY" },
  { name: "fireworks", baseUrl: "https://api.fireworks.ai/inference/v1", key: "FIREWORKS_API_KEY" },
  { name: "groq", baseUrl: "https://api.groq.com/openai/v1", key: "GROQ_API_KEY" },
  { name: "openai", baseUrl: "https://api.openai.com/v1", key: "OPENAI_API_KEY" },
] as const;

export type ProviderConfig = Pick<Config, (typeof KNOWN)[number]["key"] | "MOCK_PROVIDER_URL">;

/** The providers this deployment can call: those with a key set, plus the mock in dev and CI. */
export function configuredProviders(config: ProviderConfig): Map<string, Provider> {
  const providers = new Map<string, Provider>();
  for (const p of KNOWN) {
    const apiKey = config[p.key];
    if (apiKey) providers.set(p.name, { name: p.name, baseUrl: p.baseUrl, apiKey });
  }
  if (config.MOCK_PROVIDER_URL)
    providers.set("mock", { name: "mock", baseUrl: config.MOCK_PROVIDER_URL.replace(/\/$/, ""), apiKey: "mock" });
  return providers;
}
