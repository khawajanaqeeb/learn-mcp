import { resolveBaseUrl } from "./auth";
import {
  getCompanyUsageStub,
  type MonthlyUsageCounts,
  type UsageMetric,
} from "./company-usage";
import { forTenant, type SqlClient } from "./db";
import { isAdminRole, type TenantContext, type TenantDbBinding } from "./tenant";

export const PLAN_IDS = ["free", "pro", "team"] as const;
export type PlanId = (typeof PLAN_IDS)[number];
export type PaidPlanId = "pro" | "team";

export interface PlanDefinition {
  id: PlanId;
  name: string;
  priceUsdMonthly: number;
  limits: {
    toolCalls: number;
    reportRuns: number;
    bulkImports: number;
  };
  description: string;
}

/**
 * Three Stockroom plans sized to comfortably cover Cloudflare Workers,
 * Durable Objects, Queues, Workers AI embeddings, and Neon Postgres costs.
 */
export const PLAN_CATALOG: Record<PlanId, PlanDefinition> = {
  free: {
    id: "free",
    name: "Free Starter",
    priceUsdMonthly: 0,
    limits: {
      toolCalls: 50,
      reportRuns: 2,
      bulkImports: 2,
    },
    description: "Evaluation tier for small teams testing Stockroom.",
  },
  pro: {
    id: "pro",
    name: "Pro",
    priceUsdMonthly: 29,
    limits: {
      toolCalls: 2_000,
      reportRuns: 50,
      bulkImports: 50,
    },
    description: "Growing distributors with daily sales analytics and bulk imports.",
  },
  team: {
    id: "team",
    name: "Team",
    priceUsdMonthly: 99,
    limits: {
      toolCalls: 15_000,
      reportRuns: 500,
      bulkImports: 500,
    },
    description: "High-volume multi-rep operations with priority background capacity.",
  },
};

export interface CompanyPlanRecord {
  orgId: string;
  planId: PlanId;
  status: "active" | "past_due" | "cancelled";
  stripeCustomerId: string | null;
  stripeSubscriptionId: string | null;
  lastEventCreatedAt: number;
  updatedAt: string;
}

export function shouldHideUpgradeLinks(workerEnv: Partial<Env>): boolean {
  return String(workerEnv.HIDE_UPGRADE_LINKS ?? "false").toLowerCase() === "true";
}

export async function getCompanyPlanFromDb(
  client: SqlClient,
  orgId: string,
): Promise<CompanyPlanRecord> {
  const res = await client.query<{
    org_id: string;
    plan_id: PlanId;
    status: "active" | "past_due" | "cancelled";
    stripe_customer_id: string | null;
    stripe_subscription_id: string | null;
    last_event_created_at: string | number;
    updated_at: string;
  }>(
    `SELECT org_id, plan_id, status, stripe_customer_id, stripe_subscription_id,
            last_event_created_at, updated_at::text
       FROM public.company_plans
      WHERE org_id = $1
      LIMIT 1`,
    [orgId],
  );

  const row = res.rows[0];
  if (!row) {
    return {
      orgId,
      planId: "free",
      status: "active",
      stripeCustomerId: null,
      stripeSubscriptionId: null,
      lastEventCreatedAt: 0,
      updatedAt: new Date(0).toISOString(),
    };
  }

  return {
    orgId: row.org_id,
    planId: row.plan_id,
    status: row.status,
    stripeCustomerId: row.stripe_customer_id,
    stripeSubscriptionId: row.stripe_subscription_id,
    lastEventCreatedAt: Number(row.last_event_created_at ?? 0),
    updatedAt: row.updated_at,
  };
}

/**
 * Creates a Stripe Test-Mode Checkout Session for the signed-in company.
 * - Allowed ONLY for company `owner` or `admin`.
 * - Refuses live Stripe keys (`sk_live_`) on principle in this bootcamp.
 * - Records `session_id -> (org_id, target_plan_id)` in Neon so the webhook
 *   never trusts client-controlled metadata.
 */
export async function createCheckoutSessionForCompany(
  workerEnv: Env,
  tenant: TenantContext,
  targetPlanId: PaidPlanId,
): Promise<
  | {
      ok: true;
      sessionId: string;
      checkoutUrl: string;
      plan: PlanDefinition;
      mode: "stripe_api" | "stripe_test_stub";
    }
  | { ok: false; status: number; error: string }
> {
  if (!isAdminRole(tenant.role)) {
    return {
      ok: false,
      status: 403,
      error: `403 Forbidden: Only company admins or owners can upgrade the company plan. Your current role is "${tenant.role}".`,
    };
  }

  const secretKey = (workerEnv.STRIPE_SECRET_KEY ?? "").trim();
  if (secretKey.startsWith("sk_live_")) {
    return {
      ok: false,
      status: 400,
      error:
        "Refused: Live Stripe keys (sk_live_*) are forbidden in this bootcamp environment. Use Stripe test mode (sk_test_*) only.",
    };
  }

  const baseURL = resolveBaseUrl(workerEnv);
  const plan = PLAN_CATALOG[targetPlanId];
  const priceId =
    targetPlanId === "team"
      ? (workerEnv.STRIPE_PRICE_TEAM ?? "").trim()
      : (workerEnv.STRIPE_PRICE_PRO ?? "").trim();

  let sessionId = `cs_test_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
  let checkoutUrl = `https://checkout.stripe.com/c/pay/${sessionId}`;
  let mode: "stripe_api" | "stripe_test_stub" = "stripe_test_stub";

  const hasRealStripeTestKey =
    secretKey.startsWith("sk_test_") &&
    !secretKey.includes("placeholder") &&
    !secretKey.includes("replace_me") &&
    priceId.startsWith("price_") &&
    !priceId.startsWith("price_test_");

  if (hasRealStripeTestKey) {
    const form = new URLSearchParams({
      mode: "subscription",
      "line_items[0][price]": priceId,
      "line_items[0][quantity]": "1",
      success_url: `${baseURL}/billing/success?session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${baseURL}/billing/cancel`,
      client_reference_id: tenant.orgId,
    });

    const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secretKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });

    if (!res.ok) {
      return {
        ok: false,
        status: 502,
        error: `Stripe Checkout session creation failed with HTTP ${res.status}.`,
      };
    }

    const body = (await res.json()) as { id?: string; url?: string };
    if (!body.id || !body.url) {
      return {
        ok: false,
        status: 502,
        error: "Stripe Checkout returned an incomplete session response.",
      };
    }
    sessionId = body.id;
    checkoutUrl = body.url;
    mode = "stripe_api";
  }

  // Record session_id -> (org_id, target_plan_id) in Neon under Forced RLS
  await forTenant(workerEnv, tenant, async (client) => {
    await client.query(
      `INSERT INTO public.billing_checkout_sessions (
         org_id, session_id, target_plan_id, created_by_user_id, status
       )
       VALUES ($1, $2, $3, $4, 'open')`,
      [tenant.orgId, sessionId, targetPlanId, tenant.userId],
    );
  });

  return { ok: true, sessionId, checkoutUrl, plan, mode };
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * Generates a Stripe-compatible `t=<ts>,v1=<hex>` signature header over the raw body.
 * Used both in `verifyStripeSignature` and in automated billing tests.
 */
export async function signStripeWebhookPayload(
  webhookSecret: string,
  rawBody: string,
  timestampSec: number = Math.floor(Date.now() / 1000),
): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(webhookSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signedPayload = `${timestampSec}.${rawBody}`;
  const mac = await crypto.subtle.sign("HMAC", key, enc.encode(signedPayload));
  return `t=${timestampSec},v1=${bytesToHex(new Uint8Array(mac))}`;
}

/**
 * Verifies Stripe's `Stripe-Signature` header on the RAW request body bytes
 * using Web Crypto HMAC-SHA256, constant-time comparison, and 5-minute replay tolerance.
 */
export async function verifyStripeSignature(
  webhookSecret: string,
  rawBody: string,
  sigHeader: string | null | undefined,
  nowSec: number = Math.floor(Date.now() / 1000),
): Promise<{ ok: boolean; error?: string }> {
  if (!webhookSecret) {
    return { ok: false, error: "STRIPE_WEBHOOK_SECRET is not configured." };
  }
  if (!sigHeader) {
    return { ok: false, error: "Missing Stripe-Signature header." };
  }

  let timestamp = 0;
  const v1Sigs: string[] = [];
  for (const part of sigHeader.split(",")) {
    const [k, v] = part.trim().split("=");
    if (k === "t" && v) timestamp = Number(v);
    if (k === "v1" && v) v1Sigs.push(v);
  }

  if (!timestamp || v1Sigs.length === 0) {
    return { ok: false, error: "Malformed Stripe-Signature header." };
  }
  if (Math.abs(nowSec - timestamp) > 300) {
    return { ok: false, error: "Stripe webhook timestamp is outside tolerance." };
  }

  const expectedHeader = await signStripeWebhookPayload(
    webhookSecret,
    rawBody,
    timestamp,
  );
  const expectedSig = expectedHeader.split("v1=")[1] ?? "";

  for (const candidate of v1Sigs) {
    if (candidate.length !== expectedSig.length) continue;
    let diff = 0;
    for (let i = 0; i < expectedSig.length; i++) {
      diff |= expectedSig.charCodeAt(i) ^ candidate.charCodeAt(i);
    }
    if (diff === 0) {
      return { ok: true };
    }
  }

  return { ok: false, error: "Invalid Stripe webhook signature." };
}

export interface StripeWebhookResult {
  ok: boolean;
  status: number;
  action:
    | "upgraded"
    | "updated"
    | "cancelled"
    | "duplicate_ignored"
    | "stale_event_ignored"
    | "ignored_unknown_session"
    | "ignored_event_type"
    | "rejected";
  orgId?: string;
  planId?: PlanId;
  error?: string;
}

/**
 * Handles incoming Stripe webhooks (`POST /webhooks/stripe`):
 * 1. Verifies HMAC signature on the RAW request body BEFORE JSON.parse.
 * 2. Resolves the company ONLY from our stored Neon session/subscription record
 *    via the narrow `SECURITY DEFINER` lookup — NEVER from client metadata!
 * 3. Enters `forTenant(env, orgId, ...)` under Forced RLS.
 * 4. Guarantees idempotency (stores `event_id` in `stripe_webhook_events`) and
 *    ignores out-of-order events (`event.created < last_event_created_at`).
 */
export async function handleStripeWebhook(
  workerEnv: Env,
  rawBody: string,
  sigHeader: string | null | undefined,
): Promise<StripeWebhookResult> {
  const sigCheck = await verifyStripeSignature(
    workerEnv.STRIPE_WEBHOOK_SECRET ?? "",
    rawBody,
    sigHeader,
  );
  if (!sigCheck.ok) {
    return {
      ok: false,
      status: 400,
      action: "rejected",
      error: sigCheck.error,
    };
  }

  let event: {
    id?: string;
    type?: string;
    created?: number;
    data?: { object?: Record<string, unknown> };
  };
  try {
    event = JSON.parse(rawBody);
  } catch {
    return {
      ok: false,
      status: 400,
      action: "rejected",
      error: "Invalid JSON payload.",
    };
  }

  const eventId = typeof event.id === "string" ? event.id : "";
  const eventType = typeof event.type === "string" ? event.type : "";
  const eventCreatedAt =
    typeof event.created === "number"
      ? event.created
      : Math.floor(Date.now() / 1000);
  const obj = event.data?.object ?? {};

  if (!eventId || !eventType) {
    return {
      ok: false,
      status: 400,
      action: "rejected",
      error: "Missing Stripe event id or type.",
    };
  }

  // Step 1: Narrow lookup (without trusting event.data.object.metadata!)
  let resolvedOrgId: string | null = null;
  let recordedTargetPlan: PaidPlanId | null = null;

  if (eventType === "checkout.session.completed") {
    const sessionId = typeof obj.id === "string" ? obj.id : "";
    if (!sessionId) {
      return { ok: true, status: 200, action: "ignored_unknown_session" };
    }
    const lookup = await forTenant(workerEnv, "webhook-lookup", async (client) => {
      const r = await client.query<{ org_id: string; target_plan_id: PaidPlanId }>(
        "SELECT org_id, target_plan_id FROM public.lookup_org_for_checkout_session($1)",
        [sessionId],
      );
      return r.rows[0] ?? null;
    });
    if (!lookup) {
      return { ok: true, status: 200, action: "ignored_unknown_session" };
    }
    resolvedOrgId = lookup.org_id;
    recordedTargetPlan = lookup.target_plan_id;
  } else if (
    eventType === "customer.subscription.deleted" ||
    eventType === "customer.subscription.updated"
  ) {
    const subId = typeof obj.id === "string" ? obj.id : "";
    if (!subId) {
      return { ok: true, status: 200, action: "ignored_unknown_session" };
    }
    const orgId = await forTenant(workerEnv, "webhook-lookup", async (client) => {
      const r = await client.query<{ org_id: string | null }>(
        "SELECT public.lookup_org_for_subscription($1) AS org_id",
        [subId],
      );
      return r.rows[0]?.org_id ?? null;
    });
    if (!orgId) {
      return { ok: true, status: 200, action: "ignored_unknown_session" };
    }
    resolvedOrgId = orgId;
  } else {
    return { ok: true, status: 200, action: "ignored_event_type" };
  }

  // Step 2: Enter Forced RLS transaction for the verified orgId ONLY
  return forTenant(workerEnv, resolvedOrgId, async (client) => {
    // Idempotency check: process each Stripe event_id at most once
    const inserted = await client.query<{ event_id: string }>(
      `INSERT INTO public.stripe_webhook_events (org_id, event_id, event_type, event_created_at)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (org_id, event_id) DO NOTHING
       RETURNING event_id`,
      [resolvedOrgId!, eventId, eventType, eventCreatedAt],
    );
    if (inserted.rows.length === 0) {
      return {
        ok: true,
        status: 200,
        action: "duplicate_ignored" as const,
        orgId: resolvedOrgId!,
      };
    }

    // Out-of-order check: ignore events older than the plan change already applied
    const current = await getCompanyPlanFromDb(client, resolvedOrgId!);
    if (eventCreatedAt < current.lastEventCreatedAt) {
      return {
        ok: true,
        status: 200,
        action: "stale_event_ignored" as const,
        orgId: resolvedOrgId!,
        planId: current.planId,
      };
    }

    if (eventType === "checkout.session.completed") {
      const sessionId = String(obj.id);
      const customerId = typeof obj.customer === "string" ? obj.customer : null;
      const subscriptionId =
        typeof obj.subscription === "string" ? obj.subscription : null;
      const nextPlan: PlanId = recordedTargetPlan ?? "pro";

      await client.query(
        `INSERT INTO public.company_plans (
           org_id, plan_id, status, stripe_customer_id, stripe_subscription_id,
           last_event_created_at, updated_at
         )
         VALUES ($1, $2, 'active', $3, $4, $5, now())
         ON CONFLICT (org_id) DO UPDATE
           SET plan_id = EXCLUDED.plan_id,
               status = 'active',
               stripe_customer_id = COALESCE(EXCLUDED.stripe_customer_id, public.company_plans.stripe_customer_id),
               stripe_subscription_id = COALESCE(EXCLUDED.stripe_subscription_id, public.company_plans.stripe_subscription_id),
               last_event_created_at = EXCLUDED.last_event_created_at,
               updated_at = now()`,
        [resolvedOrgId!, nextPlan, customerId, subscriptionId, eventCreatedAt],
      );

      await client.query(
        `UPDATE public.billing_checkout_sessions
            SET status = 'completed', completed_at = now()
          WHERE org_id = $1 AND session_id = $2`,
        [resolvedOrgId!, sessionId],
      );

      return {
        ok: true,
        status: 200,
        action: "upgraded" as const,
        orgId: resolvedOrgId!,
        planId: nextPlan,
      };
    }

    if (eventType === "customer.subscription.deleted") {
      await client.query(
        `UPDATE public.company_plans
            SET plan_id = 'free',
                status = 'cancelled',
                last_event_created_at = $2,
                updated_at = now()
          WHERE org_id = $1`,
        [resolvedOrgId!, eventCreatedAt],
      );
      return {
        ok: true,
        status: 200,
        action: "cancelled" as const,
        orgId: resolvedOrgId!,
        planId: "free" as const,
      };
    }

    // customer.subscription.updated
    const subStatus = String(obj.status ?? "active");
    const mappedStatus =
      subStatus === "canceled" || subStatus === "cancelled"
        ? "cancelled"
        : subStatus === "past_due" || subStatus === "unpaid"
          ? "past_due"
          : "active";
    const nextPlan: PlanId =
      mappedStatus === "cancelled" ? "free" : current.planId;

    await client.query(
      `UPDATE public.company_plans
          SET plan_id = $2,
              status = $3,
              last_event_created_at = $4,
              updated_at = now()
        WHERE org_id = $1`,
      [resolvedOrgId!, nextPlan, mappedStatus, eventCreatedAt],
    );

    return {
      ok: true,
      status: 200,
      action: mappedStatus === "cancelled" ? ("cancelled" as const) : ("updated" as const),
      orgId: resolvedOrgId!,
      planId: nextPlan,
    };
  });
}

/**
 * Checks the company's plan in Neon + atomically increments the company's
 * monthly counter in `CompanyUsage` Durable Object (`org:<orgId>`).
 * Returns null if allowed, or a clear, recoverable MCP error result with
 * limit, reset date, and (unless HIDE_UPGRADE_LINKS=true) upgrade instructions.
 */
export async function enforceCompanyPlanUsage(
  workerEnv: Env,
  tenant: TenantContext,
  metric: UsageMetric = "toolCalls",
  overrideLimit?: number,
): Promise<{
  isError: true;
  content: Array<{ type: "text"; text: string }>;
} | null> {
  const planRecord = await forTenant(workerEnv, tenant, (client) =>
    getCompanyPlanFromDb(client, tenant.orgId),
  );
  const planDef = PLAN_CATALOG[planRecord.planId];
  const limit = overrideLimit ?? planDef.limits[metric];

  const stub = getCompanyUsageStub(workerEnv, tenant.orgId);
  const decision = await stub.consumeUsage(metric, limit);

  if (decision.allowed) {
    return null;
  }

  const hideUpgrade = shouldHideUpgradeLinks(workerEnv);
  const upgradeNote = hideUpgrade
    ? "Your company's monthly allowance will reset automatically on the reset date."
    : `A company admin can call upgrade_plan(plan="pro") to open Stripe Checkout outside the chat and increase your monthly limit.`;

  return {
    isError: true,
    content: [
      {
        type: "text",
        text: `Plan limit reached (${planDef.name} plan): your company has used ${decision.used}/${decision.limit} ${metric} for ${decision.monthKey}. Usage resets on ${decision.resetsAt}. ${upgradeNote}`,
      },
    ],
  };
}

/**
 * Run-time plan check for background Queue consumers and Workflows:
 * if a company's paid subscription was cancelled while work was queued,
 * stop immediately instead of finishing on a plan they no longer have.
 */
export async function verifyCompanyPlanForBackgroundWork(
  workerEnv: Env,
  orgId: string,
  dbBinding: TenantDbBinding = "HYPERDRIVE",
): Promise<{ allowed: boolean; reason?: string; planId: PlanId }> {
  const plan = await forTenant(workerEnv, { orgId, dbBinding }, (client) =>
    getCompanyPlanFromDb(client, orgId),
  );
  if (plan.status === "cancelled" || plan.status === "past_due") {
    return {
      allowed: false,
      planId: plan.planId,
      reason: `Background job stopped: company subscription status is "${plan.status}" (plan: ${plan.planId}).`,
    };
  }
  return { allowed: true, planId: plan.planId };
}

export async function getPlanAndUsageSummary(
  workerEnv: Env,
  tenant: TenantContext,
): Promise<{
  plan: CompanyPlanRecord;
  definition: PlanDefinition;
  usage: MonthlyUsageCounts;
  hideUpgradeLinks: boolean;
}> {
  const [plan, usage] = await Promise.all([
    forTenant(workerEnv, tenant, (client) =>
      getCompanyPlanFromDb(client, tenant.orgId),
    ),
    getCompanyUsageStub(workerEnv, tenant.orgId).getUsage(),
  ]);
  return {
    plan,
    definition: PLAN_CATALOG[plan.planId],
    usage,
    hideUpgradeLinks: shouldHideUpgradeLinks(workerEnv),
  };
}
