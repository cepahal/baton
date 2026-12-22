import { z } from "zod";

export const DOMAIN_LABELS = ["frontend", "backend", "ml", "data", "infra", "unknown"] as const;
export const DomainLabel = z.enum(DOMAIN_LABELS);
export type DomainLabel = z.infer<typeof DomainLabel>;

export const DomainClassification = z.object({
  label: DomainLabel,
  confidence: z.number().min(0).max(1),
  reasons: z.array(z.string()),
});
export type DomainClassification = z.infer<typeof DomainClassification>;
