/**
 * Simulates a signed Stripe Test-Mode `checkout.session.completed` webhook
 * against the live `learn-mcp-step-20` Worker for the latest open Checkout session.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Client } from "pg";

function loadVars(): Record<string, string> {
  const root = path.resolve(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
    "..",
  );
  const raw = fs.readFileSync(path.join(root, ".dev.vars"), "utf8");
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const eq = t.indexOf("=");
    if (eq > 0) {
      out[t.slice(0, eq).trim()] = t
        .slice(eq + 1)
        .trim()
        .replace(/^psql\s+/i, "")
        .replace(/^['"]|['"]$/g, "")
        .trim();
    }
  }
  return out;
}

async function main() {
  const vars = loadVars();
  const db = new Client({ connectionString: vars.DATABASE_URL });
  await db.connect();
  const res = await db.query<{
    session_id: string;
    org_id: string;
    target_plan_id: string;
  }>(
    `SELECT session_id, org_id, target_plan_id
       FROM public.billing_checkout_sessions
      WHERE status = 'open'
      ORDER BY created_at DESC
      LIMIT 1`,
  );
  await db.end();

  const session = res.rows[0];
  if (!session) {
    console.error("No open checkout session found in Neon.");
    process.exit(1);
  }
  console.log("Found open Checkout session:", session);

  const ts = Math.floor(Date.now() / 1000);
  const payload = JSON.stringify({
    id: `evt_live_test_${crypto.randomUUID().slice(0, 8)}`,
    type: "checkout.session.completed",
    created: ts,
    data: {
      object: {
        id: session.session_id,
        customer: "cus_test_bitcraft",
        subscription: `sub_test_${crypto.randomUUID().slice(0, 8)}`,
      },
    },
  });

  const mac = crypto
    .createHmac("sha256", vars.STRIPE_WEBHOOK_SECRET)
    .update(`${ts}.${payload}`)
    .digest("hex");
  const sig = `t=${ts},v1=${mac}`;

  const webhookUrl =
    process.argv[2] ??
    "https://learn-mcp-step-20.naqeebkns.workers.dev/webhooks/stripe";
  const httpRes = await fetch(webhookUrl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Stripe-Signature": sig,
    },
    body: payload,
  });
  console.log(`POST ${webhookUrl} -> HTTP ${httpRes.status}`);
  console.log(await httpRes.text());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
