import { z } from "zod";

export const NewPromptSet = z.object({
  name: z.string().trim().min(1).max(100),
  prompts: z
    .array(
      z.object({
        input: z.string().min(1).max(8000),
        /** Optional expected answer the judge compares against. */
        reference: z.string().max(8000).optional(),
      }),
    )
    .min(1)
    .max(200),
});
export type NewPromptSet = z.infer<typeof NewPromptSet>;
