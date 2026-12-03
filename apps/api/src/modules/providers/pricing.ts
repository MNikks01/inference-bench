import { readFileSync } from "node:fs";
import { z } from "zod";

const Price = z.object({
  /** USD per million input tokens. */
  inputPerMTok: z.number().nonnegative(),
  /** USD per million output tokens. */
  outputPerMTok: z.number().nonnegative(),
});

export const PriceTableSchema = z.record(z.string().min(1), z.record(z.string().min(1), Price));
export type PriceTable = z.infer<typeof PriceTableSchema>;

/** Loads the price table from a file, failing fast at boot on a malformed one. */
export function loadPriceTable(file: string | undefined): PriceTable {
  const path = file ?? new URL("../../../pricing.json", import.meta.url);
  return PriceTableSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

/** Cost in USD of one call, or null when the model is unpriced or the provider reported no usage. */
export function costUsd(table: PriceTable, provider: string, model: string, tokens: { input: number | null; output: number | null }) {
  const price = table[provider]?.[model];
  if (!price || tokens.input === null || tokens.output === null) return null;
  return (tokens.input * price.inputPerMTok + tokens.output * price.outputPerMTok) / 1_000_000;
}
