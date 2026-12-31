import { DurableObject } from "cloudflare:workers";

export interface PoDraftItem {
  sku: string;
  productId: string;
  productName: string;
  supplierId: string;
  supplierName: string;
  unitCostCents: number;
  quantity: number;
}

export interface PoDraftSnapshot {
  items: PoDraftItem[];
  notes: string;
  itemCount: number;
  totalUnits: number;
  estimatedCents: number;
  updatedAt: string | null;
}

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  limit: number;
  resetInSeconds: number;
}

const DRAFT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const RATE_WINDOW_MS = 60 * 1000; // 1 minute
const READ_LIMIT_PER_MIN = 120;
const WRITE_LIMIT_PER_MIN = 20;

/**
 * Per-user SQLite Durable Object (`org:<orgId>:user:<userId>`) for Stockroom Inventory.
 * Holds:
 *  1. Multi-turn Purchase Order draft lines (survives restarts/reconnects, auto-cleaned after 24h via Alarm)
 *  2. Per-user sliding-window rate limits (120 reads/min, 20 writes/min)
 */
export class PoDraftState extends DurableObject {
  private initialized = false;

  private ensureTables(): void {
    if (this.initialized) return;
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS po_draft_items (
        sku TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        product_name TEXT NOT NULL,
        supplier_id TEXT NOT NULL,
        supplier_name TEXT NOT NULL,
        unit_cost_cents INTEGER NOT NULL,
        quantity INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS po_draft_meta (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS rate_hits (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        ts INTEGER NOT NULL
      );
    `);
    this.initialized = true;
  }

  private async touchAlarm(): Promise<void> {
    await this.ctx.storage.setAlarm(Date.now() + DRAFT_TTL_MS);
  }

  async alarm(): Promise<void> {
    this.ensureTables();
    this.ctx.storage.sql.exec("DELETE FROM po_draft_items");
    this.ctx.storage.sql.exec("DELETE FROM po_draft_meta");
    this.ctx.storage.sql.exec("DELETE FROM rate_hits WHERE ts < ?", Date.now() - RATE_WINDOW_MS);
  }

  async checkRateLimit(kind: "read" | "write"): Promise<RateLimitResult> {
    this.ensureTables();
    const now = Date.now();
    const cutoff = now - RATE_WINDOW_MS;
    const limit = kind === "write" ? WRITE_LIMIT_PER_MIN : READ_LIMIT_PER_MIN;

    this.ctx.storage.sql.exec("DELETE FROM rate_hits WHERE ts < ?", cutoff);
    const rows = this.ctx.storage.sql
      .exec<{ count: number; oldest: number | null }>(
        "SELECT COUNT(*) AS count, MIN(ts) AS oldest FROM rate_hits WHERE kind = ?",
        kind,
      )
      .toArray();

    const current = rows[0]?.count ?? 0;
    const oldest = rows[0]?.oldest ?? now;
    const resetInSeconds = Math.max(1, Math.ceil((oldest + RATE_WINDOW_MS - now) / 1000));

    if (current >= limit) {
      return { allowed: false, remaining: 0, limit, resetInSeconds };
    }

    this.ctx.storage.sql.exec("INSERT INTO rate_hits (kind, ts) VALUES (?, ?)", kind, now);
    return {
      allowed: true,
      remaining: Math.max(0, limit - current - 1),
      limit,
      resetInSeconds,
    };
  }

  async getDraft(): Promise<PoDraftSnapshot> {
    this.ensureTables();
    const items = this.ctx.storage.sql
      .exec<{
        sku: string;
        product_id: string;
        product_name: string;
        supplier_id: string;
        supplier_name: string;
        unit_cost_cents: number;
        quantity: number;
      }>(
        "SELECT sku, product_id, product_name, supplier_id, supplier_name, unit_cost_cents, quantity FROM po_draft_items ORDER BY sku ASC",
      )
      .toArray()
      .map((r) => ({
        sku: r.sku,
        productId: r.product_id,
        productName: r.product_name,
        supplierId: r.supplier_id,
        supplierName: r.supplier_name,
        unitCostCents: r.unit_cost_cents,
        quantity: r.quantity,
      }));

    const metaRows = this.ctx.storage.sql
      .exec<{ k: string; v: string }>("SELECT k, v FROM po_draft_meta")
      .toArray();
    const meta = new Map(metaRows.map((m) => [m.k, m.v]));

    const totalUnits = items.reduce((sum, i) => sum + i.quantity, 0);
    const estimatedCents = items.reduce((sum, i) => sum + i.unitCostCents * i.quantity, 0);

    return {
      items,
      notes: meta.get("notes") ?? "",
      itemCount: items.length,
      totalUnits,
      estimatedCents,
      updatedAt: meta.get("updatedAt") ?? null,
    };
  }

  async addItem(item: PoDraftItem, notes?: string): Promise<PoDraftSnapshot> {
    this.ensureTables();
    const existing = this.ctx.storage.sql
      .exec<{ quantity: number }>("SELECT quantity FROM po_draft_items WHERE sku = ?", item.sku)
      .toArray();

    const nextQty = (existing[0]?.quantity ?? 0) + item.quantity;
    this.ctx.storage.sql.exec(
      `INSERT INTO po_draft_items (sku, product_id, product_name, supplier_id, supplier_name, unit_cost_cents, quantity)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(sku) DO UPDATE SET
         product_id = excluded.product_id,
         product_name = excluded.product_name,
         supplier_id = excluded.supplier_id,
         supplier_name = excluded.supplier_name,
         unit_cost_cents = excluded.unit_cost_cents,
         quantity = excluded.quantity`,
      item.sku,
      item.productId,
      item.productName,
      item.supplierId,
      item.supplierName,
      item.unitCostCents,
      nextQty,
    );

    const nowIso = new Date().toISOString();
    this.ctx.storage.sql.exec(
      "INSERT INTO po_draft_meta (k, v) VALUES ('updatedAt', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
      nowIso,
    );
    if (notes !== undefined) {
      this.ctx.storage.sql.exec(
        "INSERT INTO po_draft_meta (k, v) VALUES ('notes', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v",
        notes,
      );
    }

    await this.touchAlarm();
    return this.getDraft();
  }

  async clearDraft(): Promise<PoDraftSnapshot> {
    this.ensureTables();
    this.ctx.storage.sql.exec("DELETE FROM po_draft_items");
    this.ctx.storage.sql.exec("DELETE FROM po_draft_meta");
    return this.getDraft();
  }
}
