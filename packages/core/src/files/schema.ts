import { z } from "zod";

export const TouchedFile = z.object({
  path: z.string().min(1),
  ranges: z.array(z.tuple([z.number().int().positive(), z.number().int().positive()])),
});
export type TouchedFile = z.infer<typeof TouchedFile>;
