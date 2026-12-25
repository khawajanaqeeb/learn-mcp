import {
  createRequestStateCodec,
  type RequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";
import type { TenantContext } from "./tenant";

export const DEFAULT_CONFIRMATION_TTL_SECONDS = 300; // 5 minutes

export interface ConfirmationPayload {
  toolName: string;
  expectedConfirmationText: string;
  summary: string;
}

/**
 * Produces a deterministic JSON string of the target arguments, excluding
 * confirmation fields (`confirmationToken`, `confirmationText`), so the
 * sealed `requestState` is strictly bound to the exact record being mutated.
 */
export function canonicalizeArgs(args: Record<string, unknown>): string {
  const sortValue = (val: unknown): unknown => {
    if (Array.isArray(val)) return val.map(sortValue);
    if (val && typeof val === "object") {
      const sorted: Record<string, unknown> = {};
      for (const key of Object.keys(val as Record<string, unknown>).sort()) {
        if (key === "confirmationToken" || key === "confirmationText") continue;
        const v = (val as Record<string, unknown>)[key];
        if (v !== undefined) sorted[key] = sortValue(v);
      }
      return sorted;
    }
    return val;
  };
  return JSON.stringify(sortValue(args));
}

/**
 * Builds the exact binding context passed into MCP SDK v2's
 * `createRequestStateCodec({ bind })`.
 *
 * Our `bind` function binds FIVE security-critical properties:
 *   1. `orgId`        — verified company ID from OAuth JWT + D1
 *   2. `userId`       — verified user ID from OAuth JWT + D1
 *   3. `toolName`     — exact destructive tool being confirmed
 *   4. `canonicalArgs`— sorted JSON of the target arguments (e.g. exact orderCode or email)
 *   5. `exp`          — short TTL (300s), enforced automatically by `createRequestStateCodec`
 *
 * If ANY of those change (different user, different company, different tool,
 * different target argument, tampered bytes, or expired), `verify()` rejects it
 * in constant time.
 */
function buildSyntheticServerContext(
  tenant: Pick<TenantContext, "orgId" | "userId">,
  toolName: string,
  targetArgs: Record<string, unknown>,
): ServerContext {
  const canonical = canonicalizeArgs(targetArgs);
  return {
    mcpReq: {
      method: `tools/call:${toolName}`,
      id: `${tenant.orgId}\0${tenant.userId}\0${canonical}`,
    },
  } as unknown as ServerContext;
}

export function createConfirmationCodec(
  secret: string,
  ttlSeconds: number = DEFAULT_CONFIRMATION_TTL_SECONDS,
): RequestStateCodec<ConfirmationPayload> {
  if (!secret || secret.length < 16) {
    throw new Error(
      "REQUEST_STATE_SECRET must be configured with at least 16 characters.",
    );
  }
  return createRequestStateCodec<ConfirmationPayload>({
    key: secret,
    ttlSeconds,
    bind: (ctx) => `${ctx.mcpReq.method}\0${String(ctx.mcpReq.id)}`,
  });
}

export interface DestructiveConfirmationInput {
  secret: string;
  tenant: Pick<TenantContext, "orgId" | "userId">;
  toolName: string;
  targetArgs: Record<string, unknown>;
  summary: string;
  expectedConfirmationText: string;
  confirmationToken?: string;
  confirmationText?: string;
  ttlSeconds?: number;
}

export type DestructiveConfirmationOutcome =
  | { confirmed: true }
  | {
      confirmed: false;
      result: {
        isError?: boolean;
        content: Array<{ type: "text"; text: string }>;
        structuredContent?: Record<string, unknown>;
      };
    };

/**
 * Enforces user confirmation on destructive/irreversible MCP tools using:
 * - Form-mode MCP Elicitation schema (`input_required` + sealed `requestState`), AND
 * - A two-call fallback (`confirmationToken` + `confirmationText`) for clients
 *   that do not yet support native MCP Elicitation.
 *
 * Never asks for passwords, tokens, or payment details.
 */
export async function requireDestructiveConfirmation(
  input: DestructiveConfirmationInput,
): Promise<DestructiveConfirmationOutcome> {
  const ttlSeconds = input.ttlSeconds ?? DEFAULT_CONFIRMATION_TTL_SECONDS;
  const codec = createConfirmationCodec(input.secret, ttlSeconds);
  const ctx = buildSyntheticServerContext(
    input.tenant,
    input.toolName,
    input.targetArgs,
  );

  // First call: no confirmation token yet -> mint sealed requestState and ask user to confirm
  if (!input.confirmationToken || input.confirmationToken.trim().length === 0) {
    const requestState = await codec.mint(
      {
        toolName: input.toolName,
        expectedConfirmationText: input.expectedConfirmationText,
        summary: input.summary,
      },
      ctx,
    );

    const elicitationForm = {
      mode: "form" as const,
      message: `${input.summary}\n\nTo confirm this irreversible action, type "${input.expectedConfirmationText}" exactly.`,
      requestedSchema: {
        type: "object",
        properties: {
          confirmationText: {
            type: "string",
            title: "Confirmation",
            description: `Type "${input.expectedConfirmationText}" to confirm.`,
          },
        },
        required: ["confirmationText"],
      },
    };

    return {
      confirmed: false,
      result: {
        content: [
          {
            type: "text",
            text: [
              `Confirmation required (${input.toolName}): ${input.summary}`,
              `Ask the user to explicitly confirm by typing "${input.expectedConfirmationText}".`,
              `Then call ${input.toolName} again with the EXACT same arguments plus:`,
              `- confirmationText: "${input.expectedConfirmationText}"`,
              `- confirmationToken: "${requestState}"`,
              `(This sealed confirmation expires in ${ttlSeconds} seconds and is bound to your company, user, tool, and arguments.)`,
            ].join("\n"),
          },
        ],
        structuredContent: {
          organizationId: input.tenant.orgId,
          status: "input_required",
          toolName: input.toolName,
          summary: input.summary,
          expectedConfirmationText: input.expectedConfirmationText,
          confirmationToken: requestState,
          requestState,
          expiresInSeconds: ttlSeconds,
          elicitation: elicitationForm,
        },
      },
    };
  }

  // Second call: verify HMAC seal, expiry, and (orgId, userId, toolName, canonicalArgs) binding
  let decoded: ConfirmationPayload;
  try {
    decoded = await codec.verify(input.confirmationToken.trim(), ctx);
  } catch (err) {
    const code = err instanceof Error ? err.message : "invalid";
    const reason =
      code === "expired"
        ? "Confirmation token has expired. Call the tool again without a token to start a fresh confirmation."
        : code === "bind"
          ? "Confirmation token does not match this company, user, tool, or target arguments (replay or argument tampering refused)."
          : "Confirmation token is invalid or tampered with.";

    return {
      confirmed: false,
      result: {
        isError: true,
        content: [{ type: "text", text: `Confirmation refused: ${reason}` }],
      },
    };
  }

  const typed = (input.confirmationText ?? "").trim();
  if (typed.toLowerCase() !== decoded.expectedConfirmationText.toLowerCase()) {
    return {
      confirmed: false,
      result: {
        isError: true,
        content: [
          {
            type: "text",
            text: `Confirmation refused: expected confirmationText "${decoded.expectedConfirmationText}", but received "${typed || "(empty)"}".`,
          },
        ],
      },
    };
  }

  return { confirmed: true };
}
