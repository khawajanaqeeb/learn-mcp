Live MCP URL: https://learn-mcp-step-09.naqeebkns.workers.dev/mcp

Demo / Project Defence Video: https://youtu.be/Ywa6SfGLanE

# Step 09 — Generative UI with MCP Apps

## What Was Built

- **Self-Contained React Widget Build (`scripts/build-widgets.ts`):**
  - Configured Vite + `@vitejs/plugin-react` + `vite-plugin-singlefile` to bundle each React widget (`widgets/orders-table`, `widgets/sales-chart`, `widgets/order-form`) together with React, CSS, and `@modelcontextprotocol/ext-apps/react` into a single self-contained HTML string in `src/widgets/generated.ts` (zero external CDN requests, CSP-safe for the iframe sandbox).
  - Updated `npm run deploy` to automatically run `npm run build:widgets` before deploying to Cloudflare Workers.
- **Shared Theme & MCP App Hook (`widgets/shared/`):**
  - `theme.css`: uses standard MCP Apps host CSS custom properties (`--color-background-primary`, `--color-text-primary`, etc.) with `light-dark()` fallbacks, accessible focus rings, and text+icon+color status badges (never color alone).
  - `useWidgetApp.ts`: wraps `useApp`, `useHostStyles`, and `useDocumentTheme` from `@modelcontextprotocol/ext-apps/react` (no client-specific APIs like `window.openai`), handles `ontoolresult`, `safeAreaInsets`, and exposes `callTool` (`app.callServerTool`) and `sendMessage`.
- **Three Interactive Widgets Registered as `ui://` Resources (`text/html;profile=mcp-app`):**
  1. **OrdersTable (`ui://stockroom/orders-table.html` ← `list_orders`):** interactive orders table with status filter buttons (`All`, `Paid`, `Pending`, `Cancelled`) and **"Load next page"** cursor pagination calling `list_orders` back through the host, plus a **+ New Order** button.
  2. **SalesChart (`ui://stockroom/sales-chart.html` ← `get_sales_summary`):** interactive horizontal bar chart of paid revenue with live **By Month / By Product / By Customer** switcher buttons calling `get_sales_summary` back through the host.
  3. **OrderForm (`ui://stockroom/order-form.html` ← `open_order_form`):** preloads only the signed-in company's customers and products (capped at 50 each under Forced RLS), calculates live estimated totals, and calls `create_order` back through the host on submit with full server-side auth, tenant isolation, and transactional catalog-price snapshot.
- **Plain-Text Fallbacks & Model Routing:**
  - Every widget-enabled tool returns both a concise plain-text summary (`content`) and `structuredContent` so non-UI MCP clients degrade gracefully.
  - Tool descriptions clearly specify which interactive screen each tool opens so Claude and ChatGPT choose the table, chart, or order form naturally based on user intent.

## Automated Tests (`npm test`)

- **3 test files, 9/9 passed:**
  - `test/widgets.test.ts` (3/3): verified all 3 bundles are self-contained CSP-safe HTML without `window.openai`, `tools/list` exposes `_meta.ui.resourceUri` and `resources/read` returns `text/html;profile=mcp-app`, and `open_order_form` is strictly tenant-isolated under Forced RLS with plain-text fallback.
  - `test/retrieval.test.ts` (2/2) & `test/tenancy/helpers.test.ts` (4/4).

## Live Cross-Client Testing & Portability

- Deployed to `https://learn-mcp-step-09.naqeebkns.workers.dev/mcp` and tested live in both **Claude** (`claude1.png`–`claude9.png`) and **ChatGPT** (`chatgpt1.png`–`chatgpt3.png`).
- Verified all 3 widgets render in both clients, follow host theming, execute live `callServerTool` callbacks (filters, pagination, chart grouping, and order creation), and isolate tenants (`user1's Company` vs `user2's Company`).

## Practice Questions

Practice: 1 A, 2 B, 3 C, 4 D, 5 A, 6 B, 7 D, 8 C, 9 B, 10 C, 11 D, 12 A, 13 D, 14 C, 15 A

## Reflection

- **What I learned:** I learned how to build interactive React widgets for MCP Apps using only standard `@modelcontextprotocol/ext-apps` APIs, bundle them into self-contained single-file HTML `ui://` resources with Vite and `vite-plugin-singlefile`, link them to tools via `_meta.ui.resourceUri`, match Claude and ChatGPT's light/dark theme automatically, and call server tools (`list_orders`, `get_sales_summary`, `create_order`) directly from inside a widget while keeping full tenant isolation and plain-text fallbacks.
- **What was hard and how I got past it:** When I first ran `npm test` in Step 09, `@cloudflare/vitest-plugin` failed to start because it needed `CLOUDFLARE_HYPERDRIVE_LOCAL_CONNECTION_STRING_HYPERDRIVE` set for local Hyperdrive emulation, and our new widget test hit a `NOT NULL` constraint on `categories.manager_name`. I updated `vitest.config.ts` to load `CONNECTOR_DATABASE_URL` from `.dev.vars` automatically and added `manager_name` to the test seed, and all 9 tests passed. Seeing `user2` in ChatGPT initially return 0 orders before seeding also confirmed our tenant isolation was working live across clients.
- **What I will learn next on my own:** Next, I want to learn how to ship reusable company-specific instructions using Skills over MCP in Step 10 so Stockroom can give both shared guidance and per-company workflows to Claude and ChatGPT.
