// Agent OAuth — SIWS-based OAuth for agent identity
// Bridges Sign In With Solana (SIWS) to OAuth 2.0 flows, binding
// the on-chain Metaplex agent identity to an OAuth session/access token.
//
// Flow:
//   1. Agent (or user) signs a SIWS message with their Solana wallet
//   2. Server verifies the SIWS signature via nacl
//   3. Server binds the wallet + Metaplex agent identity to an OAuth session
//   4. Returns an access token (JWT) with agent claims embedded

import nacl from "tweetnacl";
import bs58 from "bs58";
import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { buildSiwsMessage } from "./siws-impl";
import type { SolanaSignInInput } from "./siws-impl";
import {
  verifyAgentIdentity,
  findAgentsByOwner,
} from "./metaplex-agent";
import type { UmiConfig } from "./metaplex-agent";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AgentOAuthSession {
  /** Unique session ID */
  sessionId: string;
  /** Solana wallet address that signed */
  walletAddress: string;
  /** Metaplex agent asset (if verified) */
  agentAsset?: string;
  /** Whether the agent identity was verified on-chain */
  agentVerified: boolean;
  /** Agent name from registration metadata */
  agentName?: string;
  /** EIP-8004 metadata URI */
  agentMetadataUri?: string;
  /** OAuth scopes granted */
  scopes: string[];
  /** OAuth client ID (the dapp/agent requesting auth) */
  clientId: string;
  /** Session issued at */
  issuedAt: number;
  /** Session expiration */
  expiresAt: number;
  /** SIWS nonce used */
  nonce: string;
}

export interface AgentOAuthToken {
  /** OAuth 2.0 access token (JWT) */
  accessToken: string;
  /** Token type */
  tokenType: string;
  /** Expires in seconds */
  expiresIn: number;
  /** OAuth scopes */
  scope: string;
  /** Agent identity embedded in the token */
  agentSubject?: string;
}

export interface AgentOAuthRequest {
  /** OAuth client ID (the requesting dapp or agent) */
  clientId: string;
  /** Requested scopes (space-separated) */
  scope: string;
  /** Redirect URI */
  redirectUri?: string;
  /** State parameter for CSRF protection */
  state?: string;
}

export interface SiwsAgentVerification {
  /** Whether SIWS verification succeeded */
  siwsVerified: boolean;
  /** Whether the on-chain agent identity was verified */
  agentVerified: boolean;
  /** Verified wallet address */
  walletAddress: string;
  /** Agent asset address if verified */
  agentAsset?: string;
  /** SIWS nonce used */
  nonce: string;
}

export interface AgentScope {
  name: string;
  description: string;
  /** Permission level */
  level: "read" | "write" | "admin" | "execute";
}

// ---------------------------------------------------------------------------
// Standard agent scopes
// ---------------------------------------------------------------------------

export const AGENT_SCOPES: Record<string, AgentScope> = {
  "agent:identity": {
    name: "Agent Identity",
    description: "Read agent on-chain identity and metadata",
    level: "read",
  },
  "agent:execute": {
    name: "Agent Execution",
    description: "Execute transactions on behalf of the agent",
    level: "execute",
  },
  "agent:balance": {
    name: "Agent Balance",
    description: "Read agent token balances",
    level: "read",
  },
  "agent:admin": {
    name: "Agent Admin",
    description: "Administer agent settings and delegation",
    level: "admin",
  },
  "wallet:read": {
    name: "Wallet Read",
    description: "Read wallet address and public key",
    level: "read",
  },
  "siws:sign": {
    name: "SIWS Sign",
    description: "Request SIWS signature verification",
    level: "read",
  },
};

export const VALID_AGENT_SCOPES = Object.keys(AGENT_SCOPES);

// ---------------------------------------------------------------------------
// Session storage interface
// ---------------------------------------------------------------------------

export interface AgentOAuthStore {
  createSession(session: AgentOAuthSession): Promise<void>;
  getSession(sessionId: string): Promise<AgentOAuthSession | null>;
  deleteSession(sessionId: string): Promise<void>;
  listSessionsByWallet(walletAddress: string): Promise<AgentOAuthSession[]>;
}

// ---------------------------------------------------------------------------
// In-memory store (default)
// ---------------------------------------------------------------------------

/**
 * Sessions are keyed by the SHA-256 hash of the session id, never by the
 * raw id: a memory dump or log of the store must not yield usable session
 * ids (same reason password stores hash credentials at rest).
 */
function sessionKey(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex");
}

export class InMemoryAgentOAuthStore implements AgentOAuthStore {
  private sessions = new Map<string, AgentOAuthSession>();
  private walletIndex = new Map<string, Set<string>>();

  async createSession(session: AgentOAuthSession): Promise<void> {
    const key = sessionKey(session.sessionId);
    this.sessions.set(key, session);
    const walletSessions = this.walletIndex.get(session.walletAddress) ?? new Set();
    walletSessions.add(key);
    this.walletIndex.set(session.walletAddress, walletSessions);
  }

  async getSession(sessionId: string): Promise<AgentOAuthSession | null> {
    return this.sessions.get(sessionKey(sessionId)) ?? null;
  }

  async deleteSession(sessionId: string): Promise<void> {
    const key = sessionKey(sessionId);
    const session = this.sessions.get(key);
    if (session) {
      this.sessions.delete(key);
      const walletSessions = this.walletIndex.get(session.walletAddress);
      if (walletSessions) {
        walletSessions.delete(key);
        if (walletSessions.size === 0) {
          this.walletIndex.delete(session.walletAddress);
        }
      }
    }
  }

  async listSessionsByWallet(walletAddress: string): Promise<AgentOAuthSession[]> {
    const sessionIds = this.walletIndex.get(walletAddress);
    if (!sessionIds) return [];
    return [...sessionIds]
      .map((id) => this.sessions.get(id))
      .filter((s): s is AgentOAuthSession => s !== undefined);
  }
}

// ---------------------------------------------------------------------------
// Agent verification with SIWS
// ---------------------------------------------------------------------------

/**
 * Verify a SIWS signature and optionally verify the agent's
 * on-chain Metaplex identity in one step.
 */
export async function verifyAgentSiws(
  input: SolanaSignInInput,
  output: {
    account: { publicKey: Uint8Array | number[] };
    signature: Uint8Array | number[];
    signedMessage: Uint8Array | number[];
  },
  agentAssetPublicKey?: string,
  umiConfig?: UmiConfig,
): Promise<SiwsAgentVerification> {
  // 1. SIWS verification (message structure + ed25519 signature)
  const publicKey = toUint8Array(output.account.publicKey);
  const signature = toUint8Array(output.signature);
  const signedMessage = toUint8Array(output.signedMessage);

  const expectedMessage = buildSiwsMessage(input);
  const decoded = new TextDecoder().decode(signedMessage);
  const siwsVerified = decoded === expectedMessage &&
    nacl.sign.detached.verify(signedMessage, signature, publicKey);

  const walletAddress = bs58.encode(publicKey);

  // 2. On-chain agent identity verification
  let agentVerified = false;
  let agentAsset = agentAssetPublicKey;

  if (agentAssetPublicKey) {
    const result = await verifyAgentIdentity(agentAssetPublicKey, umiConfig);
    agentVerified = result.verified;
  } else {
    // Auto-discover: find the first agent owned by this wallet
    const agents = await findAgentsByOwner(walletAddress, umiConfig);
    if (agents.length > 0) {
      agentAsset = agents[0].asset;
      agentVerified = true;
    }
  }

  return {
    siwsVerified,
    agentVerified,
    walletAddress,
    agentAsset,
    nonce: input.nonce ?? "",
  };
}

/**
 * Create an OAuth session after successful SIWS + agent verification.
 * This binds the Solana wallet + Metaplex agent to an OAuth session.
 */
export async function createAgentOAuthSession(
  verification: SiwsAgentVerification,
  clientId: string,
  scopes: string[],
  store: AgentOAuthStore,
  sessionDurationMs = 3600_000, // 1 hour default
): Promise<AgentOAuthSession> {
  const now = Date.now();
  const session: AgentOAuthSession = {
    // Session ids must be unguessable: 256 bits from the CSPRNG.
    // Never derive them from wallet + client + timestamp + nonce — that
    // combination is public or low-entropy and made ids predictable.
    sessionId: randomBytes(32).toString("hex"),
    walletAddress: verification.walletAddress,
    agentAsset: verification.agentAsset,
    agentVerified: verification.agentVerified,
    scopes: scopes.filter((s) => VALID_AGENT_SCOPES.includes(s)),
    clientId,
    issuedAt: now,
    expiresAt: now + sessionDurationMs,
    nonce: verification.nonce,
  };

  await store.createSession(session);
  return session;
}

/**
 * Validate OAuth scopes requested by a client against allowed scopes.
 */
export function validateAgentScopes(requestedScopes: string[]): {
  valid: boolean;
  scopes: string[];
  invalid: string[];
} {
  const valid: string[] = [];
  const invalid: string[] = [];

  for (const scope of requestedScopes) {
    if (VALID_AGENT_SCOPES.includes(scope)) {
      valid.push(scope);
    } else {
      invalid.push(scope);
    }
  }

  return {
    valid: invalid.length === 0,
    scopes: valid,
    invalid,
  };
}

/**
 * Generate a random OAuth `state` value. State is CSRF protection for the
 * authorization flow: generate it server-side, bind it to the caller's
 * session, and verify it on the callback with {@link verifyOAuthState}.
 * Never accept a caller-invented state without verifying it.
 */
export function generateOAuthState(): string {
  return randomBytes(32).toString("base64url");
}

/** Timing-safe verification of an OAuth `state` value. */
export function verifyOAuthState(expected: string, actual: string): boolean {
  if (!expected || !actual) return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && timingSafeEqual(a, b);
}

export interface AgentPkcePair {
  /** Keep secret (server/BFF-side or confidential client); send only the challenge. */
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
}

/**
 * Generate a PKCE pair (RFC 7636, S256 only — `plain` is not supported).
 * Public clients (SPAs, CLIs, agents) must use PKCE; in the BFF pattern the
 * verifier never leaves the server.
 */
export function generateAgentPkcePair(): AgentPkcePair {
  const codeVerifier = randomBytes(32).toString("base64url"); // 43 chars
  const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
  return { codeVerifier, codeChallenge, codeChallengeMethod: "S256" };
}

/** Verify a PKCE code verifier against a stored S256 challenge. */
export function verifyAgentPkceChallenge(codeVerifier: string, expectedChallenge: string): boolean {
  if (!codeVerifier || !expectedChallenge) return false;
  const actual = createHash("sha256").update(codeVerifier).digest();
  const expected = Buffer.from(expectedChallenge, "base64url");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

export interface BuildAgentAuthorizationUrlOptions {
  clientId: string;
  redirectUri: string;
  /**
   * CSRF state. If omitted, one is generated and returned so the caller can
   * bind it to the session and verify it on the callback.
   */
  state?: string;
  scopes?: string[];
  /** PKCE challenge from {@link generateAgentPkcePair}. Strongly recommended; required for public clients. */
  codeChallenge?: string;
}

/**
 * Generate an OAuth authorization endpoint URL for the agent SIWS flow.
 *
 * Security notes (BFF pattern):
 * - Wallet addresses and agent asset ids are identity data — they must NOT
 *   travel in URLs (URLs are logged by browsers, proxies, and servers).
 *   Bind them server-side to the flow via the session/nonce instead.
 *   (Earlier versions put `wallet_address`/`agent_asset` in the query
 *   string; that leak is removed.)
 * - Always send a PKCE `code_challenge` (S256) for public clients.
 *
 * Returns the URL and the state that must be verified on the callback.
 */
export function buildAgentAuthorizationUrl(
  options: BuildAgentAuthorizationUrlOptions,
): { url: string; state: string } {
  const state = options.state ?? generateOAuthState();
  const params = new URLSearchParams({
    response_type: "code",
    client_id: options.clientId,
    redirect_uri: options.redirectUri,
    state,
  });

  if (options.scopes?.length) params.set("scope", options.scopes.join(" "));
  if (options.codeChallenge) {
    params.set("code_challenge", options.codeChallenge);
    params.set("code_challenge_method", "S256");
  }

  return { url: `?${params.toString()}`, state };
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

function toUint8Array(value: Uint8Array | number[]): Uint8Array {
  return value instanceof Uint8Array ? value : Uint8Array.from(value);
}