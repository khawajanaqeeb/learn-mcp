function htmlResponse(title: string, body: string, status = 200): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${title} — Stockroom MCP</title>
  <style>
    :root { color-scheme: light dark; }
    body {
      font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      max-width: 440px;
      margin: 48px auto;
      padding: 0 16px;
      line-height: 1.5;
    }
    .card {
      border: 1px solid #8884;
      border-radius: 12px;
      padding: 24px;
    }
    h1 { font-size: 1.35rem; margin-top: 0; }
    label { display: block; font-size: 0.9rem; margin: 12px 0 4px; font-weight: 600; }
    input, select, button {
      width: 100%;
      box-sizing: border-box;
      padding: 10px 12px;
      border-radius: 8px;
      border: 1px solid #8886;
      font-size: 0.95rem;
    }
    button {
      margin-top: 16px;
      background: #2563eb;
      color: #fff;
      border: none;
      cursor: pointer;
      font-weight: 600;
    }
    button.secondary {
      background: transparent;
      color: inherit;
      border: 1px solid #8886;
    }
    .tabs { display: flex; gap: 8px; margin-bottom: 12px; }
    .tabs button { margin-top: 0; flex: 1; }
    .error { color: #dc2626; font-size: 0.9rem; margin-top: 10px; min-height: 1.2em; }
    .muted { opacity: 0.75; font-size: 0.9rem; }
    .scope-list { padding-left: 18px; }
  </style>
</head>
<body>
  <div class="card">${body}</div>
</body>
</html>`;

  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

export function renderSignInPage(search: string): Response {
  const safeSearchJson = JSON.stringify(search);
  return htmlResponse(
    "Sign in",
    `<h1>Stockroom MCP Sign In</h1>
    <p class="muted">Sign in or create an account to connect your Stockroom sales assistant to Claude or ChatGPT.</p>
    <div class="tabs">
      <button type="button" id="tab-signin">Sign In</button>
      <button type="button" id="tab-signup" class="secondary">Create Account</button>
    </div>
    <form id="auth-form">
      <div id="name-wrap" style="display:none;">
        <label for="name">Full Name</label>
        <input id="name" name="name" type="text" autocomplete="name" placeholder="Ali Khan" />
      </div>
      <label for="email">Email</label>
      <input id="email" name="email" type="email" required autocomplete="email" placeholder="ali@stockroom.example" />
      <label for="password">Password</label>
      <input id="password" name="password" type="password" required minlength="8" autocomplete="current-password" placeholder="At least 8 characters" />
      <button type="submit" id="submit-btn">Sign In</button>
      <div class="error" id="err"></div>
    </form>
    <script>
      const oauthSearch = ${safeSearchJson};
      let mode = "signin";
      const tabSignin = document.getElementById("tab-signin");
      const tabSignup = document.getElementById("tab-signup");
      const nameWrap = document.getElementById("name-wrap");
      const nameInput = document.getElementById("name");
      const submitBtn = document.getElementById("submit-btn");
      const errEl = document.getElementById("err");

      function setMode(next) {
        mode = next;
        const isSignup = mode === "signup";
        nameWrap.style.display = isSignup ? "block" : "none";
        nameInput.required = isSignup;
        submitBtn.textContent = isSignup ? "Create Account" : "Sign In";
        tabSignin.className = isSignup ? "secondary" : "";
        tabSignup.className = isSignup ? "" : "secondary";
        errEl.textContent = "";
      }
      tabSignin.onclick = () => setMode("signin");
      tabSignup.onclick = () => setMode("signup");

      document.getElementById("auth-form").onsubmit = async (e) => {
        e.preventDefault();
        errEl.textContent = "";
        submitBtn.disabled = true;
        try {
          const email = document.getElementById("email").value.trim();
          const password = document.getElementById("password").value;
          const endpoint = mode === "signup" ? "/api/auth/sign-up/email" : "/api/auth/sign-in/email";
          const payload = mode === "signup"
            ? { name: nameInput.value.trim(), email, password }
            : { email, password };
          const res = await fetch(endpoint, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            credentials: "same-origin",
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            errEl.textContent = data.message || data.error || "Authentication failed.";
            submitBtn.disabled = false;
            return;
          }
          if (oauthSearch && oauthSearch.includes("client_id=")) {
            window.location.href = "/api/auth/oauth2/authorize" + oauthSearch;
          } else {
            document.querySelector(".card").innerHTML =
              "<h1>Signed in</h1><p>You are signed in to Stockroom MCP. You can now connect from Claude or ChatGPT.</p>";
          }
        } catch (err) {
          errEl.textContent = "Network error. Please try again.";
          submitBtn.disabled = false;
        }
      };
    </script>`
  );
}

export function renderSelectOrgPage(search: string): Response {
  const safeSearchJson = JSON.stringify(search);
  return htmlResponse(
    "Select Company",
    `<h1>Choose Your Company</h1>
    <p class="muted">Select which company workspace to connect to this AI assistant.</p>
    <form id="org-form">
      <label for="org-select">Company</label>
      <select id="org-select" required></select>
      <button type="submit" id="continue-btn">Continue</button>
      <div class="error" id="err"></div>
    </form>
    <script>
      const oauthSearch = ${safeSearchJson};
      const select = document.getElementById("org-select");
      const errEl = document.getElementById("err");
      const btn = document.getElementById("continue-btn");

      async function loadOrgs() {
        const res = await fetch("/api/auth/organization/list", { credentials: "same-origin" });
        const orgs = await res.json().catch(() => []);
        if (!Array.isArray(orgs) || orgs.length === 0) {
          errEl.textContent = "No companies found for your account.";
          btn.disabled = true;
          return;
        }
        for (const org of orgs) {
          const opt = document.createElement("option");
          opt.value = org.id;
          opt.textContent = org.name;
          select.appendChild(opt);
        }
      }
      loadOrgs();

      document.getElementById("org-form").onsubmit = async (e) => {
        e.preventDefault();
        errEl.textContent = "";
        btn.disabled = true;
        try {
          const setRes = await fetch("/api/auth/organization/set-active", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ organizationId: select.value }),
            credentials: "same-origin",
          });
          if (!setRes.ok) {
            errEl.textContent = "Could not select company.";
            btn.disabled = false;
            return;
          }
          const contRes = await fetch("/api/auth/oauth2/continue", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              postLogin: true,
              oauth_query: oauthSearch.replace(/^\\?/, ""),
            }),
            credentials: "same-origin",
          });
          const data = await contRes.json().catch(() => ({}));
          const nextUrl = data.url || data.uri;
          if (nextUrl) {
            window.location.href = nextUrl;
          } else {
            errEl.textContent = data.message || "Could not continue OAuth flow.";
            btn.disabled = false;
          }
        } catch {
          errEl.textContent = "Network error. Please try again.";
          btn.disabled = false;
        }
      };
    </script>`
  );
}

export function renderConsentPage(url: URL): Response {
  const clientId = url.searchParams.get("client_id") ?? "Unknown client";
  const scope = url.searchParams.get("scope") ?? "openid profile email";
  const scopes = scope.split(/\s+/).filter(Boolean);
  const safeClient = clientId.replace(/[<>&"]/g, "");
  const safeScopesHtml = scopes
    .map((s) => `<li><code>${s.replace(/[<>&"]/g, "")}</code></li>`)
    .join("");
  const safeSearchJson = JSON.stringify(url.search);

  return htmlResponse(
    "Authorize Access",
    `<h1>Authorize Stockroom MCP</h1>
    <p class="muted"><strong>${safeClient}</strong> wants to access your Stockroom sales workspace.</p>
    <p>Requested permissions:</p>
    <ul class="scope-list">${safeScopesHtml}</ul>
    <button type="button" id="approve-btn">Approve Access</button>
    <button type="button" id="deny-btn" class="secondary">Deny</button>
    <div class="error" id="err"></div>
    <script>
      const oauthSearch = ${safeSearchJson};
      const errEl = document.getElementById("err");
      async function submitConsent(accept) {
        errEl.textContent = "";
        try {
          const res = await fetch("/api/auth/oauth2/consent", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              accept,
              oauth_query: oauthSearch.replace(/^\\?/, ""),
            }),
            credentials: "same-origin",
          });
          const data = await res.json().catch(() => ({}));
          const nextUrl = data.url || data.uri;
          if (nextUrl) {
            window.location.href = nextUrl;
          } else if (!res.ok) {
            errEl.textContent = data.message || data.error_description || "Consent request failed.";
          }
        } catch {
          errEl.textContent = "Network error. Please try again.";
        }
      }
      document.getElementById("approve-btn").onclick = () => submitConsent(true);
      document.getElementById("deny-btn").onclick = () => submitConsent(false);
    </script>`
  );
}

export function renderAcceptInvitePage(url: URL): Response {
  const inviteId = (url.searchParams.get("id") ?? "").trim();
  const safeIdJson = JSON.stringify(inviteId);
  const safeIdHtml = inviteId.replace(/[<>&"]/g, "");

  return htmlResponse(
    "Accept Company Invitation",
    `<h1>Accept Company Invitation</h1>
    <p class="muted">Invitation ID: <code>${safeIdHtml || "(missing)"}</code></p>
    <p class="muted">You must be signed in with the exact email address that was invited.</p>
    <button type="button" id="accept-btn">Accept Invitation</button>
    <a href="/sign-in" style="display:block;text-align:center;margin-top:12px;">Need to sign in or create an account first?</a>
    <div class="error" id="err"></div>
    <script>
      const inviteId = ${safeIdJson};
      const btn = document.getElementById("accept-btn");
      const errEl = document.getElementById("err");
      if (!inviteId) {
        btn.disabled = true;
        errEl.textContent = "Missing invitation id in URL.";
      }
      btn.onclick = async () => {
        errEl.textContent = "";
        btn.disabled = true;
        try {
          const res = await fetch("/api/accept-invite", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ invitationId: inviteId }),
            credentials: "same-origin",
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok) {
            errEl.textContent = data.error || "Could not accept invitation.";
            btn.disabled = false;
            return;
          }
          document.querySelector(".card").innerHTML =
            "<h1>Invitation Accepted</h1><p>You have joined <strong>" +
            (data.organizationName || "the company") +
            "</strong> as <code>" +
            (data.role || "member") +
            "</code>. Reconnect your MCP connector in Claude or ChatGPT to choose this company.</p>";
        } catch {
          errEl.textContent = "Network error. Please try again.";
          btn.disabled = false;
        }
      };
    </script>`
  );
}
