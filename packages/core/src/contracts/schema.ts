import { z } from "zod";

export const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "ANY"] as const;
export const HttpMethod = z.enum(HTTP_METHODS);
export type HttpMethod = z.infer<typeof HttpMethod>;

export const FIELD_KINDS = ["string", "number", "boolean", "array", "object", "unknown"] as const;
export type FieldKind = (typeof FIELD_KINDS)[number];

export type Endpoint = {
  method: HttpMethod;
  path: string;
  file: string;
};

export type ShapeField = { name: string; kind: FieldKind };

export type Shape = {
  name: string;
  fields: ShapeField[];
  file: string;
};

export type FileContracts = {
  routes: Endpoint[];
  calls: Endpoint[];
  shapes: Shape[];
};

export const ContractIssue = z.object({
  kind: z.enum(["route", "shape"]),
  message: z.string().min(1).max(240),
  otherSessionId: z.string().min(1),
});
export type ContractIssue = z.infer<typeof ContractIssue>;
