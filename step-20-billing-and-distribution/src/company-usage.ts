import { DurableObject } from "cloudflare:workers";
import { tenantObjectName } from "./tenant";

export type UsageMetric = "toolCalls" | "reportRuns" | "bulkImports";

export interface MonthlyUsageCounts {
  monthKey: string;
  toolCalls: number;
  reportRuns: number;
  bulkImports: number;
  resetsAt: string;
}

export interface UsageConsumeResult {
  allowed: boolean;
  metric: UsageMetric;
  used: number;
  limit: number;
  remaining: number;
  monthKey: string;
  resetsAt: string;
}

export function getCurrentMonthKey(now: Date = new Date()): string {
  const yyyy = now.getUTCFullYear();
  const mm = String(now.getUTCMonth() + 1).padStart(2, "0");
  return `${yyyy}-${mm}`;
}

export function getNextMonthResetIso(monthKey: string): string {
  const [yStr, mStr] = monthKey.split("-");
  const y = Number(yStr) || new Date().getUTCFullYear();
  const m = Number(mStr) || 1;
  const next = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1, 0, 0, 0));
  return next.toISOString();
}

/**
 * Strongly consistent per-company Durable Object (`org:<orgId>`).
 *
 * Because Cloudflare routes every request for `org:<orgId>` through one
 * single-threaded Durable Object instance, concurrent calls (even 20 at once
 * via `Promise.all`) are serialized atomically and can NEVER exceed the
 * company's monthly plan limit.
 */
export class CompanyUsage extends DurableObject<Env> {
  private storageKey(monthKey: string): string {
    return `usage:${monthKey}`;
  }

  async getUsage(monthKey: string = getCurrentMonthKey()): Promise<MonthlyUsageCounts> {
    const stored = await this.ctx.storage.get<{
      toolCalls: number;
      reportRuns: number;
      bulkImports: number;
    }>(this.storageKey(monthKey));

    return {
      monthKey,
      toolCalls: stored?.toolCalls ?? 0,
      reportRuns: stored?.reportRuns ?? 0,
      bulkImports: stored?.bulkImports ?? 0,
      resetsAt: getNextMonthResetIso(monthKey),
    };
  }

  async consumeUsage(
    metric: UsageMetric,
    limit: number,
    monthKey: string = getCurrentMonthKey(),
  ): Promise<UsageConsumeResult> {
    const key = this.storageKey(monthKey);
    const current = (await this.ctx.storage.get<{
      toolCalls: number;
      reportRuns: number;
      bulkImports: number;
    }>(key)) ?? { toolCalls: 0, reportRuns: 0, bulkImports: 0 };

    const usedBefore = current[metric];
    const resetsAt = getNextMonthResetIso(monthKey);

    if (usedBefore >= limit) {
      return {
        allowed: false,
        metric,
        used: usedBefore,
        limit,
        remaining: 0,
        monthKey,
        resetsAt,
      };
    }

    const updated = {
      ...current,
      [metric]: usedBefore + 1,
    };
    await this.ctx.storage.put(key, updated);

    return {
      allowed: true,
      metric,
      used: updated[metric],
      limit,
      remaining: Math.max(0, limit - updated[metric]),
      monthKey,
      resetsAt,
    };
  }

  async resetUsage(monthKey: string = getCurrentMonthKey()): Promise<void> {
    await this.ctx.storage.delete(this.storageKey(monthKey));
  }
}

/**
 * Always derives the CompanyUsage Durable Object name strictly from the
 * verified `orgId` (`org:<orgId>`), never from tool input.
 */
export function getCompanyUsageStub(
  workerEnv: Env,
  orgId: string,
): DurableObjectStub<CompanyUsage> {
  const name = tenantObjectName({ orgId, userId: "company" }, "company");
  const id = workerEnv.COMPANY_USAGE.idFromName(name);
  return workerEnv.COMPANY_USAGE.get(id);
}
