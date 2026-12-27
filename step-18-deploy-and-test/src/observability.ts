import type { TenantContext } from "./tenant";

export const SERVICE_NAME = "learn-mcp-step-18";

export type ToolCallOutcome =
  | "ok"
  | "error"
  | "denied"
  | "rate_limited"
  | "confirmation_required";

export interface StructuredToolLog {
  kind: "mcp.tool.call";
  ts: string;
  service: string;
  tool: string;
  orgId: string;
  userId: string;
  requestId: string;
  traceId: string;
  durationMs: number;
  outcome: ToolCallOutcome;
  errorType?: string;
}

export interface StructuredSpanLog {
  kind: "mcp.span";
  ts: string;
  service: string;
  spanName: string;
  spanId: string;
  traceId: string;
  orgId?: string;
  durationMs: number;
  status: "ok" | "error";
  errorType?: string;
  attributes: Record<string, string | number | boolean>;
}

const FORBIDDEN_ATTR_KEYS = new Set([
  "authorization",
  "token",
  "secret",
  "password",
  "email",
  "phone",
  "address",
  "customeremail",
  "webhooksecret",
  "connectionstring",
]);

/**
 * Extracts a 32-hex W3C trace ID from `traceparent` if present, or generates
 * a fresh one so HTTP requests, DB spans, Queues, and Workflows link together.
 */
export function resolveTraceId(traceparent?: string | null): string {
  if (traceparent) {
    const parts = traceparent.trim().split("-");
    if (parts.length >= 2 && /^[0-9a-f]{32}$/i.test(parts[1])) {
      return parts[1].toLowerCase();
    }
  }
  return crypto.randomUUID().replace(/-/g, "");
}

/**
 * Strips any accidentally passed sensitive attribute keys before emitting
 * structured telemetry to Workers Logs.
 */
export function sanitizeSpanAttributes(
  attrs: Record<string, string | number | boolean | undefined>,
): Record<string, string | number | boolean> {
  const safe: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined) continue;
    if (FORBIDDEN_ATTR_KEYS.has(key.toLowerCase())) continue;
    safe[key] = value;
  }
  return safe;
}

/**
 * Pure builder for structured JSON tool-call logs (never includes secrets,
 * bearer tokens, or customer PII).
 */
export function buildStructuredToolLog(input: {
  tool: string;
  tenant: Pick<TenantContext, "orgId" | "userId" | "requestId">;
  durationMs: number;
  outcome: ToolCallOutcome;
  traceId?: string;
  errorType?: string;
}): StructuredToolLog {
  return {
    kind: "mcp.tool.call",
    ts: new Date().toISOString(),
    service: SERVICE_NAME,
    tool: input.tool,
    orgId: input.tenant.orgId,
    userId: input.tenant.userId,
    requestId: input.tenant.requestId,
    traceId: input.traceId ?? input.tenant.requestId.replace(/-/g, ""),
    durationMs: Math.max(0, Math.round(input.durationMs)),
    outcome: input.outcome,
    ...(input.errorType ? { errorType: input.errorType } : {}),
  };
}

/**
 * Emits one structured JSON log line for an MCP tool call to Cloudflare Workers Logs.
 */
export function logToolCall(input: {
  tool: string;
  tenant: Pick<TenantContext, "orgId" | "userId" | "requestId">;
  durationMs: number;
  outcome: ToolCallOutcome;
  traceId?: string;
  errorType?: string;
}): StructuredToolLog {
  const entry = buildStructuredToolLog(input);
  console.log(JSON.stringify(entry));
  return entry;
}

/**
 * Records a custom span around an async operation (Neon DB transaction,
 * Cloudflare Queue publish/consume, Workflow start, or Durable Object call)
 * and emits structured JSON telemetry with linked `traceId` and `durationMs`.
 */
export async function withSpan<T>(
  spanName: string,
  options: {
    traceId?: string;
    orgId?: string;
    attributes?: Record<string, string | number | boolean | undefined>;
  },
  fn: () => Promise<T>,
): Promise<T> {
  const startedAt = Date.now();
  const spanId = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
  const traceId = options.traceId ?? crypto.randomUUID().replace(/-/g, "");
  const safeAttrs = sanitizeSpanAttributes(options.attributes ?? {});

  try {
    const result = await fn();
    const span: StructuredSpanLog = {
      kind: "mcp.span",
      ts: new Date().toISOString(),
      service: SERVICE_NAME,
      spanName,
      spanId,
      traceId,
      ...(options.orgId ? { orgId: options.orgId } : {}),
      durationMs: Math.max(0, Date.now() - startedAt),
      status: "ok",
      attributes: safeAttrs,
    };
    console.log(JSON.stringify(span));
    return result;
  } catch (err) {
    const errorType =
      err instanceof Error ? err.name || "Error" : "UnknownError";
    const span: StructuredSpanLog = {
      kind: "mcp.span",
      ts: new Date().toISOString(),
      service: SERVICE_NAME,
      spanName,
      spanId,
      traceId,
      ...(options.orgId ? { orgId: options.orgId } : {}),
      durationMs: Math.max(0, Date.now() - startedAt),
      status: "error",
      errorType,
      attributes: safeAttrs,
    };
    console.log(JSON.stringify(span));
    throw err;
  }
}
