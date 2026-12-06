/**
 * BFF security primitives: session cookies, CSRF double-submit, PKCE S256.
 */
import { describe, expect, it } from "vitest";
import {
  generateBffSessionId,
  generateCsrfToken,
  generateOAuthState,
  serializeBffSessionCookie,
  clearBffSessionCookie,
  serializeCsrfCookie,
  parseCookieHeader,
  verifyCsrfToken,
  generatePkcePair,
  verifyPkceChallenge,
} from "../bff";

describe("BFF session ids", () => {
  it("are high-entropy and unique", () => {
    const a = generateBffSessionId();
    const b = generateBffSessionId();
    expect(a).not.toBe(b);
    expect(a.length).toBeGreaterThanOrEqual(43); // 32 bytes base64url
    expect(generateOAuthState()).not.toBe(generateOAuthState());
    expect(generateCsrfToken()).not.toBe(generateCsrfToken());
  });
});

describe("session cookie serialization", () => {
  it("defaults to HttpOnly + Secure + SameSite=Lax with the __Host- prefix", () => {
    const cookie = serializeBffSessionCookie("abc123");
    expect(cookie).toContain("__Host-agent-session=abc123");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
    expect(cookie).toContain("Path=/");
    expect(cookie).toContain("Max-Age=3600");
  });

  it("rejects __Host- without Secure or with a non-root path", () => {
    expect(() => serializeBffSessionCookie("x", { secure: false })).toThrow();
    expect(() => serializeBffSessionCookie("x", { path: "/api" })).toThrow();
  });

  it("rejects SameSite=None without Secure", () => {
    expect(() =>
      serializeBffSessionCookie("x", { name: "s", sameSite: "none", secure: false }),
    ).toThrow();
  });

  it("rejects cookie-unsafe session ids", () => {
    expect(() => serializeBffSessionCookie("a;b")).toThrow();
    expect(() => serializeBffSessionCookie("a b")).toThrow();
  });

  it("clear cookie expires immediately and stays HttpOnly", () => {
    const cookie = clearBffSessionCookie();
    expect(cookie).toContain("Max-Age=0");
    expect(cookie).toContain("HttpOnly");
  });
});

describe("CSRF cookie + double-submit verification", () => {
  it("CSRF cookie is readable by the SPA (no HttpOnly) but still Secure", () => {
    const cookie = serializeCsrfCookie("tok123");
    expect(cookie).not.toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Lax");
  });

  it("verifies only exact matches and rejects missing tokens", () => {
    expect(verifyCsrfToken("abc", "abc")).toBe(true);
    expect(verifyCsrfToken("abc", "abd")).toBe(false);
    expect(verifyCsrfToken("abc", "abcd")).toBe(false);
    expect(verifyCsrfToken(undefined, "abc")).toBe(false);
    expect(verifyCsrfToken("abc", undefined)).toBe(false);
    expect(verifyCsrfToken("", "")).toBe(false);
  });
});

describe("cookie header parsing", () => {
  it("parses names and values, tolerating junk", () => {
    const parsed = parseCookieHeader("a=1; __Host-agent-session=xyz; broken; b=two=2");
    expect(parsed.a).toBe("1");
    expect(parsed["__Host-agent-session"]).toBe("xyz");
    expect(parsed.b).toBe("two=2");
    expect(parseCookieHeader(null)).toEqual({});
    expect(parseCookieHeader(undefined)).toEqual({});
  });
});

describe("PKCE S256", () => {
  it("generates an RFC 7636 verifier and matching S256 challenge", async () => {
    const pair = await generatePkcePair();
    expect(pair.codeChallengeMethod).toBe("S256");
    expect(pair.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(pair.codeVerifier.length).toBeLessThanOrEqual(128);
    expect(pair.codeChallenge).not.toBe(pair.codeVerifier);
    await expect(verifyPkceChallenge(pair.codeVerifier, pair.codeChallenge)).resolves.toBe(true);
  });

  it("rejects wrong verifiers and empty inputs", async () => {
    const pair = await generatePkcePair();
    const other = await generatePkcePair();
    await expect(verifyPkceChallenge(other.codeVerifier, pair.codeChallenge)).resolves.toBe(false);
    await expect(verifyPkceChallenge("", pair.codeChallenge)).resolves.toBe(false);
    await expect(verifyPkceChallenge(pair.codeVerifier, "")).resolves.toBe(false);
  });

  it("matches the RFC 7636 Appendix B test vector", async () => {
    await expect(
      verifyPkceChallenge(
        "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      ),
    ).resolves.toBe(true);
  });
});
