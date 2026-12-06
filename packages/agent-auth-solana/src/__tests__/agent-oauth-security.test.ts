/**
 * Security hardening tests for agent OAuth:
 * unguessable session ids, hashed session storage, PKCE S256,
 * state generation/verification, and identity-free authorization URLs.
 */
import { describe, expect, it } from "vitest";
import {
  InMemoryAgentOAuthStore,
  buildAgentAuthorizationUrl,
  createAgentOAuthSession,
  generateAgentPkcePair,
  generateOAuthState,
  verifyAgentPkceChallenge,
  verifyOAuthState,
} from "../agent-oauth";
import type { AgentOAuthSession, SiwsAgentVerification } from "../agent-oauth";

const verification: SiwsAgentVerification = {
  siwsVerified: true,
  agentVerified: true,
  walletAddress: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
  agentAsset: "Asset1111111111111111111111111111111111111",
  nonce: "test-nonce",
};

describe("createAgentOAuthSession", () => {
  it("generates unguessable, unique 256-bit session ids", async () => {
    const store = new InMemoryAgentOAuthStore();
    const a = await createAgentOAuthSession(verification, "client-1", ["agent:identity"], store);
    const b = await createAgentOAuthSession(verification, "client-1", ["agent:identity"], store);
    expect(a.sessionId).not.toBe(b.sessionId);
    expect(a.sessionId).toMatch(/^[0-9a-f]{64}$/);
  });

  it("round-trips through the store and deletes cleanly", async () => {
    const store = new InMemoryAgentOAuthStore();
    const session = await createAgentOAuthSession(verification, "client-1", [], store);
    await expect(store.getSession(session.sessionId)).resolves.toMatchObject({
      sessionId: session.sessionId,
    });
    await store.deleteSession(session.sessionId);
    await expect(store.getSession(session.sessionId)).resolves.toBeNull();
    const byWallet = await store.listSessionsByWallet(verification.walletAddress);
    expect(byWallet).toHaveLength(0);
  });

  it("store does not key sessions by the raw session id", async () => {
    const store = new InMemoryAgentOAuthStore();
    const session: AgentOAuthSession = {
      sessionId: "raw-session-id-for-test",
      walletAddress: verification.walletAddress,
      agentVerified: false,
      scopes: [],
      clientId: "client-1",
      issuedAt: Date.now(),
      expiresAt: Date.now() + 1000,
      nonce: "n",
    };
    await store.createSession(session);
    const internalKeys = Object.keys(
      (store as unknown as { sessions: Map<string, unknown> }).sessions,
    );
    // Map keys are not enumerable via Object.keys; check via iterator instead.
    const keys = [...(store as unknown as { sessions: Map<string, unknown> }).sessions.keys()];
    expect(keys).not.toContain("raw-session-id-for-test");
    expect(internalKeys).toEqual([]);
    await expect(store.getSession("raw-session-id-for-test")).resolves.toMatchObject({
      walletAddress: verification.walletAddress,
    });
  });
});

describe("OAuth state", () => {
  it("generates unique values and verifies timing-safely", () => {
    const a = generateOAuthState();
    const b = generateOAuthState();
    expect(a).not.toBe(b);
    expect(verifyOAuthState(a, a)).toBe(true);
    expect(verifyOAuthState(a, b)).toBe(false);
    expect(verifyOAuthState("", a)).toBe(false);
    expect(verifyOAuthState(a, "")).toBe(false);
  });
});

describe("PKCE S256", () => {
  it("generates and verifies a pair", () => {
    const pair = generateAgentPkcePair();
    expect(pair.codeChallengeMethod).toBe("S256");
    expect(pair.codeVerifier.length).toBe(43);
    expect(verifyAgentPkceChallenge(pair.codeVerifier, pair.codeChallenge)).toBe(true);
    const other = generateAgentPkcePair();
    expect(verifyAgentPkceChallenge(other.codeVerifier, pair.codeChallenge)).toBe(false);
    expect(verifyAgentPkceChallenge("", pair.codeChallenge)).toBe(false);
  });

  it("matches the RFC 7636 Appendix B test vector", () => {
    expect(
      verifyAgentPkceChallenge(
        "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
        "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      ),
    ).toBe(true);
  });
});

describe("buildAgentAuthorizationUrl", () => {
  it("includes state + PKCE and never identity data", () => {
    const pair = generateAgentPkcePair();
    const { url, state } = buildAgentAuthorizationUrl({
      clientId: "client-1",
      redirectUri: "https://example.com/callback",
      scopes: ["agent:identity"],
      codeChallenge: pair.codeChallenge,
    });
    expect(state.length).toBeGreaterThanOrEqual(43);
    expect(url).toContain(`state=${encodeURIComponent(state)}`);
    expect(url).toContain("code_challenge=");
    expect(url).toContain("code_challenge_method=S256");
    expect(url).not.toContain("wallet_address");
    expect(url).not.toContain("agent_asset");
    expect(url).not.toContain(verification.walletAddress);
  });

  it("honors a caller-provided (server-bound) state", () => {
    const { url, state } = buildAgentAuthorizationUrl({
      clientId: "c",
      redirectUri: "https://example.com/cb",
      state: "bound-state",
    });
    expect(state).toBe("bound-state");
    expect(url).toContain("state=bound-state");
  });
});
