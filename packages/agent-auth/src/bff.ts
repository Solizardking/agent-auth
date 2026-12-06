/**
 * Backend-for-Frontend (BFF) session security primitives.
 *
 * Implements the Auth0 BFF pattern for browser clients: OAuth/OIDC token
 * negotiation and storage happen on a confidential server (the BFF), never
 * in the SPA. The browser only ever holds an opaque session id in an
 * HttpOnly + Secure + SameSite cookie, plus a CSRF token it must echo back
 * on state-changing requests (double-submit). Access/ID/refresh tokens are
 * server-side only — they must never be serialized to the browser, stored
 * in localStorage/sessionStorage, or placed in URLs.
 *
 * These helpers are runtime-agnostic (Web Crypto) so the same code can run
 * in Node, Cloudflare Workers, and other edge runtimes.
 */

// ---------------------------------------------------------------------------
// Random tokens
// ---------------------------------------------------------------------------

function base64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return base64url(buf);
}

/**
 * Generate an opaque, high-entropy session id for a BFF session cookie.
 * 256 bits of entropy by default. Never derive session ids from user
 * identifiers, timestamps, or nonces — they must be unguessable.
 */
export function generateBffSessionId(bytes = 32): string {
  return randomToken(bytes);
}

/** Generate a random OAuth `state` value (CSRF protection for the flow). */
export function generateOAuthState(bytes = 32): string {
  return randomToken(bytes);
}

/** Generate a CSRF token for the double-submit cookie pattern. */
export function generateCsrfToken(bytes = 32): string {
  return randomToken(bytes);
}

// ---------------------------------------------------------------------------
// Constant-time comparison
// ---------------------------------------------------------------------------

/** Timing-safe string comparison (length-independent for equal inputs). */
export function timingSafeEqualString(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const ab = enc.encode(a);
  const bb = enc.encode(b);
  let diff = ab.length ^ bb.length;
  const len = Math.max(ab.length, bb.length);
  for (let i = 0; i < len; i++) {
    diff |= (ab[i % Math.max(ab.length, 1)] ?? 0) ^ (bb[i % Math.max(bb.length, 1)] ?? 0);
  }
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Session cookies
// ---------------------------------------------------------------------------

export interface BffSessionCookieOptions {
  /** Cookie name. @default "__Host-agent-session" */
  name?: string;
  /** Max-Age in seconds. @default 3600 */
  maxAgeSeconds?: number;
  /**
   * SameSite policy. "lax" is the default: it blocks cross-site POST CSRF
   * while keeping top-level navigation working. Use "strict" when the SPA
   * and BFF are strictly same-site and no cross-site top-level GET flow
   * (e.g. an IdP redirect back) needs the cookie.
   * @default "lax"
   */
  sameSite?: "lax" | "strict" | "none";
  /** Cookie path. Must be "/" when the `__Host-` prefix is used. @default "/" */
  path?: string;
  /**
   * Emit the `Secure` attribute. Required for the `__Host-` prefix and for
   * any production deployment. Only disable for local http development.
   * @default true
   */
  secure?: boolean;
}

const DEFAULT_SESSION_COOKIE = "__Host-agent-session";

/**
 * Serialize the BFF session cookie. The cookie value is an opaque session
 * id — never an access token, ID token, or refresh token.
 *
 * Defaults follow the BFF whitepaper: HttpOnly (inaccessible to JS),
 * Secure, SameSite=Lax, Path=/, and the `__Host-` prefix (which requires
 * Secure + Path=/ + no Domain, and is enforced below).
 */
export function serializeBffSessionCookie(
  sessionId: string,
  options: BffSessionCookieOptions = {},
): string {
  const name = options.name ?? DEFAULT_SESSION_COOKIE;
  const maxAge = Math.max(0, Math.floor(options.maxAgeSeconds ?? 3600));
  const sameSite = options.sameSite ?? "lax";
  const path = options.path ?? "/";
  const secure = options.secure ?? true;

  if (name.startsWith("__Host-")) {
    if (!secure) throw new Error("__Host- cookies require the Secure attribute");
    if (path !== "/") throw new Error("__Host- cookies require Path=/");
  }
  if (sameSite === "none" && !secure) {
    throw new Error("SameSite=None cookies require the Secure attribute");
  }
  if (/[\s;,]/.test(sessionId)) {
    throw new Error("Session id contains characters that are unsafe in a cookie value");
  }

  const parts = [`${name}=${sessionId}`, `Path=${path}`, "HttpOnly"];
  if (secure) parts.push("Secure");
  parts.push(`SameSite=${sameSite[0].toUpperCase()}${sameSite.slice(1)}`);
  parts.push(`Max-Age=${maxAge}`);
  return parts.join("; ");
}

/** Serialize an expired session cookie (logout / revocation). */
export function clearBffSessionCookie(options: BffSessionCookieOptions = {}): string {
  return serializeBffSessionCookie("", { ...options, maxAgeSeconds: 0 });
}

/**
 * Serialize the CSRF cookie for the double-submit pattern. Unlike the
 * session cookie this one is intentionally NOT HttpOnly: the SPA reads it
 * and echoes the value in a request header; the BFF compares the two.
 * The CSRF token alone grants nothing — it is bound to the session cookie
 * by the server-side comparison.
 */
export function serializeCsrfCookie(
  csrfToken: string,
  options: Omit<BffSessionCookieOptions, "name"> & { name?: string } = {},
): string {
  const name = options.name ?? "agent-csrf";
  const maxAge = Math.max(0, Math.floor(options.maxAgeSeconds ?? 3600));
  const sameSite = options.sameSite ?? "lax";
  const path = options.path ?? "/";
  const secure = options.secure ?? true;
  if (/[\s;,]/.test(csrfToken)) {
    throw new Error("CSRF token contains characters that are unsafe in a cookie value");
  }
  const parts = [`${name}=${csrfToken}`, `Path=${path}`];
  if (secure) parts.push("Secure");
  parts.push(`SameSite=${sameSite[0].toUpperCase()}${sameSite.slice(1)}`);
  parts.push(`Max-Age=${maxAge}`);
  return parts.join("; ");
}

/** Parse a `Cookie` request header into a name → value map. */
export function parseCookieHeader(header: string | null | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const name = part.slice(0, idx).trim();
    if (!name) continue;
    out[name] = part.slice(idx + 1).trim();
  }
  return out;
}

// ---------------------------------------------------------------------------
// CSRF (double-submit)
// ---------------------------------------------------------------------------

/**
 * Verify a double-submit CSRF check: the token in the cookie must match
 * the token the client echoed (header or form field). Compare in constant
 * time. Call this on every state-changing BFF request (POST/PUT/PATCH/
 * DELETE) before proxying to the API with the server-side access token.
 */
export function verifyCsrfToken(
  cookieToken: string | undefined,
  submittedToken: string | undefined,
): boolean {
  if (!cookieToken || !submittedToken) return false;
  return timingSafeEqualString(cookieToken, submittedToken);
}

// ---------------------------------------------------------------------------
// PKCE (RFC 7636, S256 only)
// ---------------------------------------------------------------------------

export interface PkcePair {
  /** Keep server-side (BFF) or in the confidential client; send only the challenge. */
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
}

async function sha256Base64url(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return base64url(new Uint8Array(digest));
}

/**
 * Generate a PKCE pair. Only S256 is supported — the `plain` method offers
 * no protection and is rejected by {@link verifyPkceChallenge} callers by
 * construction (challenges are always computed with SHA-256).
 */
export async function generatePkcePair(): Promise<PkcePair> {
  // 32 random bytes → 43-char verifier (RFC 7636 allows 43–128 chars).
  const codeVerifier = randomToken(32);
  const codeChallenge = await sha256Base64url(codeVerifier);
  return { codeVerifier, codeChallenge, codeChallengeMethod: "S256" };
}

/** Verify a PKCE code verifier against a stored S256 challenge. */
export async function verifyPkceChallenge(
  codeVerifier: string,
  expectedChallenge: string,
): Promise<boolean> {
  if (!codeVerifier || !expectedChallenge) return false;
  const actual = await sha256Base64url(codeVerifier);
  return timingSafeEqualString(actual, expectedChallenge);
}
