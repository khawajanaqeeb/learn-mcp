import { describe, expect, it } from "vitest";
import {
  createTenantEnvelope,
  tenantKey,
  tenantObjectName,
} from "../../src/tenant";

describe("tenant-scoped helpers (KV keys, Durable Object names, envelopes)", () => {
  const ctxA = {
    orgId: "org-alpha",
    userId: "user-1",
    requestId: "req-100",
  };
  const ctxB = {
    orgId: "org-beta",
    userId: "user-1",
    requestId: "req-101",
  };

  it("tenantKey prefixes every KV key with org:<orgId>: and prevents collisions", () => {
    const keyA = tenantKey(ctxA, "settings");
    const keyB = tenantKey(ctxB, "settings");
    expect(keyA).toBe("org:org-alpha:settings");
    expect(keyB).toBe("org:org-beta:settings");
    expect(keyA).not.toBe(keyB);
    expect(tenantKey(ctxA, "cache", "summary", "2026-12")).toBe(
      "org:org-alpha:cache:summary:2026-12"
    );
  });

  it("tenantKey rejects empty or unsafe segments", () => {
    expect(() => tenantKey(ctxA)).toThrow();
    expect(() => tenantKey(ctxA, "")).toThrow();
    expect(() => tenantKey(ctxA, "../other")).toThrow();
    expect(() => tenantKey(ctxA, "bad key")).toThrow();
  });

  it("tenantObjectName scopes Durable Objects per user or per company", () => {
    expect(tenantObjectName(ctxA)).toBe("org:org-alpha:user:user-1");
    expect(tenantObjectName(ctxA, "company")).toBe("org:org-alpha");
    expect(tenantObjectName(ctxA)).not.toBe(tenantObjectName(ctxB));
  });

  it("createTenantEnvelope captures orgId, userId, and requestId", () => {
    expect(createTenantEnvelope(ctxA)).toEqual({
      orgId: "org-alpha",
      userId: "user-1",
      requestId: "req-100",
    });
  });
});
