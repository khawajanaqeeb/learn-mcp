import type { ClientMetadataResourceFetch } from "@better-auth/oauth-provider";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const METADATA_FETCH_TIMEOUT_MS = 5_000;

function isDisallowedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  // Reject IPv4 private, loopback, and cloud-metadata ranges (RFC 6890)
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 100 && b >= 64 && b <= 127)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Fetches a Client ID Metadata Document (or its jwks_uri) safely inside
 * Cloudflare Workers.
 *
 * Security rules (CIMD draft / MCP 2026-07-28):
 * - Only HTTPS URLs on public hosts without embedded credentials are allowed.
 * - HTTP redirects (301, 302, 303, 307, 308) are refused to prevent SSRF and
 *   origin confusion.
 * - HTTP 304 Not Modified IS allowed through so Better Auth's CIMD plugin can
 *   revalidate cached documents using If-None-Match / ETag.
 */
export function createCimdFetcher(
  baseFetch: typeof fetch = fetch
): ClientMetadataResourceFetch {
  return async (input, init) => {
    const rawUrl =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;

    const url = new URL(rawUrl);
    if (url.protocol !== "https:") {
      throw new Error(
        `CIMD metadata URL must use HTTPS (received "${url.protocol}").`
      );
    }
    if (url.username || url.password) {
      throw new Error("CIMD metadata URL must not contain credentials.");
    }
    if (isDisallowedHost(url.hostname)) {
      throw new Error(
        `CIMD metadata fetch refused non-public host "${url.hostname}".`
      );
    }

    const headers = new Headers(init?.headers);
    if (!headers.has("Accept")) {
      headers.set("Accept", "application/json");
    }

    const response = await baseFetch(url.toString(), {
      ...init,
      headers,
      redirect: "manual",
      signal: init?.signal ?? AbortSignal.timeout(METADATA_FETCH_TIMEOUT_MS),
    });

    if (REDIRECT_STATUSES.has(response.status)) {
      throw new Error(
        `CIMD metadata fetch refused redirect (${response.status}) for ${url.origin}${url.pathname}.`
      );
    }

    // 304 Not Modified is intentionally returned as-is for If-None-Match revalidation.
    return response;
  };
}

export const fetchClientMetadataResource: ClientMetadataResourceFetch =
  createCimdFetcher();
