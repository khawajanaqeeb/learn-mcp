import type { SqlClient } from "./db";
import { createOrder } from "./sales-queries";
import type { TenantEnvelope } from "./tenant";

export const MAX_CSV_BYTES = 200_000;
export const MAX_CSV_ROWS = 1_000;
export const IMPORT_BATCH_SIZE = 50;

export const REQUIRED_CSV_COLUMNS = [
  "customer_email",
  "sku",
  "quantity",
  "order_date",
  "status",
] as const;

export interface ParsedImportRow {
  rowNumber: number; // 1-based data row number (header is line 0)
  customerEmail: string;
  sku: string;
  quantityRaw: string;
  orderDate: string;
  statusRaw: string;
}

export interface ImportQueueMessage {
  kind: "order_import_batch";
  importId: string;
  envelope: TenantEnvelope;
  rows: ParsedImportRow[];
}

export interface ImportStatusSummary {
  importId: string;
  status: "queued" | "processing" | "completed" | "refused";
  refusedReason: string | null;
  totalRows: number;
  succeededRows: number;
  failedRows: number;
  pendingRows: number;
  isFinished: boolean;
  failureSamples: Array<{ rowNumber: number; reason: string }>;
  truncatedFailureCount: number;
  createdAt: string;
  updatedAt: string;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

export function parseOrdersCsv(csvText: string):
  | { ok: true; rows: ParsedImportRow[] }
  | { ok: false; error: string } {
  const byteLen = new TextEncoder().encode(csvText).byteLength;
  if (byteLen > MAX_CSV_BYTES) {
    return {
      ok: false,
      error: `CSV exceeds the ${MAX_CSV_BYTES.toLocaleString()} byte inline limit (${byteLen.toLocaleString()} bytes). Split the file or wait for MCP File Uploads (pre-signed R2 upload).`,
    };
  }

  const rawLines = csvText
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (rawLines.length < 2) {
    return {
      ok: false,
      error:
        "CSV must include a header row (customer_email,sku,quantity,order_date,status) and at least one data row.",
    };
  }

  const headers = splitCsvLine(rawLines[0]!).map((h) => h.toLowerCase());
  const indexMap = new Map<string, number>();
  headers.forEach((h, idx) => indexMap.set(h, idx));

  const missing = REQUIRED_CSV_COLUMNS.filter((col) => !indexMap.has(col));
  if (missing.length > 0) {
    return {
      ok: false,
      error: `Missing required CSV header column(s): ${missing.join(", ")}. Expected: ${REQUIRED_CSV_COLUMNS.join(",")}.`,
    };
  }

  const dataLines = rawLines.slice(1);
  if (dataLines.length > MAX_CSV_ROWS) {
    return {
      ok: false,
      error: `CSV has ${dataLines.length} rows, exceeding the inline limit of ${MAX_CSV_ROWS} rows per import.`,
    };
  }

  const rows: ParsedImportRow[] = dataLines.map((line, idx) => {
    const cols = splitCsvLine(line);
    const get = (col: (typeof REQUIRED_CSV_COLUMNS)[number]) =>
      (cols[indexMap.get(col)!] ?? "").trim();
    return {
      rowNumber: idx + 1,
      customerEmail: get("customer_email"),
      sku: get("sku"),
      quantityRaw: get("quantity"),
      orderDate: get("order_date"),
      statusRaw: get("status"),
    };
  });

  return { ok: true, rows };
}

export function chunkRows<T>(items: T[], size = IMPORT_BATCH_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function validateParsedRow(row: ParsedImportRow):
  | {
      ok: true;
      customerEmail: string;
      sku: string;
      quantity: number;
      orderDate: string;
      status: "pending" | "paid";
    }
  | { ok: false; reason: string } {
  if (!EMAIL_RE.test(row.customerEmail)) {
    return { ok: false, reason: `Invalid customer_email "${row.customerEmail}".` };
  }
  if (!row.sku || row.sku.length > 40) {
    return { ok: false, reason: `Invalid sku "${row.sku}".` };
  }
  const qty = Number(row.quantityRaw);
  if (!Number.isInteger(qty) || qty < 1 || qty > 10_000) {
    return {
      ok: false,
      reason: `Invalid quantity "${row.quantityRaw}" (must be a whole number from 1 to 10,000).`,
    };
  }
  if (!ISO_DATE_RE.test(row.orderDate) || Number.isNaN(Date.parse(row.orderDate))) {
    return {
      ok: false,
      reason: `Invalid order_date "${row.orderDate}" (expected YYYY-MM-DD).`,
    };
  }
  const status = row.statusRaw.toLowerCase();
  if (status !== "pending" && status !== "paid") {
    return {
      ok: false,
      reason: `Invalid status "${row.statusRaw}" (must be "pending" or "paid").`,
    };
  }
  return {
    ok: true,
    customerEmail: row.customerEmail.toLowerCase(),
    sku: row.sku,
    quantity: qty,
    orderDate: row.orderDate,
    status,
  };
}

export async function createImportRecord(
  client: SqlClient,
  orgId: string,
  importId: string,
  startedByUserId: string,
  totalRows: number,
): Promise<void> {
  await client.query(
    `INSERT INTO public.imports (org_id, import_id, started_by_user_id, status, total_rows)
     VALUES ($1, $2, $3, 'queued', $4)`,
    [orgId, importId, startedByUserId, totalRows],
  );
}

export async function markImportRefused(
  client: SqlClient,
  orgId: string,
  importId: string,
  reason: string,
): Promise<void> {
  await client.query(
    `UPDATE public.imports
     SET status = 'refused', refused_reason = $3, updated_at = now()
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId, reason],
  );
}

async function refreshImportCompletionStatus(
  client: SqlClient,
  orgId: string,
  importId: string,
): Promise<void> {
  await client.query(
    `UPDATE public.imports i
     SET status = CASE
           WHEN i.status = 'refused' THEN 'refused'
           WHEN (
             SELECT COUNT(*) FROM public.import_row_results r
             WHERE r.org_id = i.org_id AND r.import_id = i.import_id
           ) >= i.total_rows THEN 'completed'
           ELSE 'processing'
         END,
         updated_at = now()
     WHERE i.org_id = $1 AND i.import_id = $2`,
    [orgId, importId],
  );
}

/**
 * Processes one batch of rows inside a single tenant transaction.
 * Idempotent per (org_id, import_id, row_number): redelivering the exact same
 * batch is a no-op for rows already recorded in public.import_row_results.
 */
export async function processImportBatch(
  client: SqlClient,
  orgId: string,
  importId: string,
  rows: ParsedImportRow[],
): Promise<{
  skippedAlreadyProcessed: number;
  succeeded: number;
  failed: number;
  refused: boolean;
}> {
  const impRes = await client.query<{ status: string }>(
    `SELECT status FROM public.imports WHERE org_id = $1 AND import_id = $2 LIMIT 1`,
    [orgId, importId],
  );
  const imp = impRes.rows[0];
  if (!imp) {
    return { skippedAlreadyProcessed: 0, succeeded: 0, failed: 0, refused: true };
  }
  if (imp.status === "refused") {
    return { skippedAlreadyProcessed: 0, succeeded: 0, failed: 0, refused: true };
  }

  let skippedAlreadyProcessed = 0;
  let succeeded = 0;
  let failed = 0;

  for (const row of rows) {
    // Idempotency check: if (org_id, import_id, row_number) already exists, skip!
    const existing = await client.query<{ row_number: number }>(
      `SELECT row_number
       FROM public.import_row_results
       WHERE org_id = $1 AND import_id = $2 AND row_number = $3
       LIMIT 1`,
      [orgId, importId, row.rowNumber],
    );
    if (existing.rows.length > 0) {
      skippedAlreadyProcessed++;
      continue;
    }

    const validated = validateParsedRow(row);
    if (!validated.ok) {
      await client.query(
        `INSERT INTO public.import_row_results (org_id, import_id, row_number, status, error_reason)
         VALUES ($1, $2, $3, 'failed', $4)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [orgId, importId, row.rowNumber, validated.reason],
      );
      failed++;
      continue;
    }

    const created = await createOrder(client, orgId, {
      customerEmail: validated.customerEmail,
      orderDate: validated.orderDate,
      status: validated.status,
      items: [{ sku: validated.sku, quantity: validated.quantity }],
    });

    if (!created.ok) {
      await client.query(
        `INSERT INTO public.import_row_results (org_id, import_id, row_number, status, error_reason)
         VALUES ($1, $2, $3, 'failed', $4)
         ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
        [orgId, importId, row.rowNumber, created.error],
      );
      failed++;
      continue;
    }

    await client.query(
      `INSERT INTO public.import_row_results (org_id, import_id, row_number, status, order_id)
       VALUES ($1, $2, $3, 'succeeded', $4)
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
      [orgId, importId, row.rowNumber, created.order.orderId],
    );
    succeeded++;
  }

  await refreshImportCompletionStatus(client, orgId, importId);
  return { skippedAlreadyProcessed, succeeded, failed, refused: false };
}

/**
 * Dead-letter queue handler: marks every unprocessed row in an exhausted batch
 * as failed so the import completes instead of waiting forever.
 */
export async function markDlqBatchFailed(
  client: SqlClient,
  orgId: string,
  importId: string,
  rows: ParsedImportRow[],
  reason: string,
): Promise<number> {
  let marked = 0;
  for (const row of rows) {
    const res = await client.query(
      `INSERT INTO public.import_row_results (org_id, import_id, row_number, status, error_reason)
       VALUES ($1, $2, $3, 'failed', $4)
       ON CONFLICT (org_id, import_id, row_number) DO NOTHING`,
      [orgId, importId, row.rowNumber, reason],
    );
    if ((res.rowCount ?? 0) > 0) marked++;
  }
  await refreshImportCompletionStatus(client, orgId, importId);
  return marked;
}

export async function getImportStatusFromDb(
  client: SqlClient,
  orgId: string,
  importId: string,
  startedByUserId: string,
  isAdmin: boolean,
): Promise<ImportStatusSummary | null> {
  const impRes = await client.query<{
    import_id: string;
    started_by_user_id: string;
    status: "queued" | "processing" | "completed" | "refused";
    refused_reason: string | null;
    total_rows: number;
    created_at: string;
    updated_at: string;
  }>(
    `SELECT import_id, started_by_user_id, status, refused_reason, total_rows,
            created_at::text AS created_at, updated_at::text AS updated_at
     FROM public.imports
     WHERE org_id = $1 AND import_id = $2
     LIMIT 1`,
    [orgId, importId],
  );

  const imp = impRes.rows[0];
  if (!imp) return null;
  if (!isAdmin && imp.started_by_user_id !== startedByUserId) {
    return null;
  }

  const countsRes = await client.query<{
    succeeded_rows: number;
    failed_rows: number;
  }>(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'succeeded')::int AS succeeded_rows,
       COUNT(*) FILTER (WHERE status = 'failed')::int AS failed_rows
     FROM public.import_row_results
     WHERE org_id = $1 AND import_id = $2`,
    [orgId, importId],
  );
  const succeededRows = countsRes.rows[0]?.succeeded_rows ?? 0;
  const failedRows = countsRes.rows[0]?.failed_rows ?? 0;
  const pendingRows = Math.max(0, imp.total_rows - succeededRows - failedRows);

  const sampleRes = await client.query<{
    row_number: number;
    error_reason: string | null;
  }>(
    `SELECT row_number, error_reason
     FROM public.import_row_results
     WHERE org_id = $1 AND import_id = $2 AND status = 'failed'
     ORDER BY row_number ASC
     LIMIT 15`,
    [orgId, importId],
  );

  const failureSamples = sampleRes.rows.map((r) => ({
    rowNumber: r.row_number,
    reason: r.error_reason ?? "Unknown error",
  }));

  const isFinished =
    imp.status === "completed" ||
    imp.status === "refused" ||
    pendingRows === 0;

  return {
    importId: imp.import_id,
    status: imp.status,
    refusedReason: imp.refused_reason,
    totalRows: imp.total_rows,
    succeededRows,
    failedRows,
    pendingRows,
    isFinished,
    failureSamples,
    truncatedFailureCount: Math.max(0, failedRows - failureSamples.length),
    createdAt: imp.created_at,
    updatedAt: imp.updated_at,
  };
}
