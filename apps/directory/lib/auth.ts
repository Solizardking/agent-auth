import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createAuthMiddleware } from "better-auth/api";
import { jwt } from "better-auth/plugins";
import { oauthProvider } from "@better-auth/oauth-provider";
import { siws } from "better-auth-solana";
import { db } from "./db";
import * as schema from "./db/schema";
import { normalizeLoopbackUri } from "./loopback";

const BASE_URL =
  process.env.BETTER_AUTH_URL ?? process.env.PORTLESS_URL ?? "http://directory.localhost";

export const auth = betterAuth({
  baseURL: BASE_URL,
  // BFF pattern: the browser only ever holds the better-auth session
  // cookie — OAuth access/ID tokens stay server-side (DB + this server)
  // and are never returned to or stored by the SPA. Pin the cookie
  // attributes explicitly instead of relying on framework defaults:
  // HttpOnly (no JS access), SameSite=Lax (CSRF resistance while keeping
  // the OAuth redirect-back working), and Secure whenever the base URL
  // is https (production). Secure is left off for local http dev only.
  advanced: {
    defaultCookieAttributes: {
      httpOnly: true,
      sameSite: "lax",
      secure: BASE_URL.startsWith("https://"),
    },
  },
  database: drizzleAdapter(db, {
    provider: "pg",
    schema,
  }),
  emailAndPassword: {
    enabled: true,
  },
  socialProviders: {
    github: {
      clientId: process.env.GITHUB_CLIENT_ID!,
      clientSecret: process.env.GITHUB_CLIENT_SECRET!,
    },
  },
  disabledPaths: ["/token"],
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      if (ctx.path === "/oauth2/register" && ctx.body) {
        const body = { ...ctx.body, token_endpoint_auth_method: "none" };

        // Vercel rewrites 127.0.0.1 → localhost in query strings,
        // so we normalize stored redirect URIs to localhost to ensure
        // the authorize comparison matches. See RFC 8252 §7.3.
        if (Array.isArray(body.redirect_uris)) {
          body.redirect_uris = body.redirect_uris.map(normalizeLoopbackUri);
        }

        return { context: { body } };
      }
    }),
  },
  plugins: [
    siws(),
    jwt(),
    oauthProvider({
      loginPage: "/sign-in",
      consentPage: "/consent",
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      // RFC 8707 — resource indicator sent by MCP clients during token exchange
      validAudiences: [BASE_URL, `${BASE_URL}/`, `${new URL(BASE_URL).origin}/api/mcp`],
      rateLimit: {
        register: { window: 60, max: 50 },
      },
      // The /.well-known/oauth-authorization-server/[...path] route already
      // handles the /api/auth subpath the plugin checks for at boot.
      silenceWarnings: {
        oauthAuthServerConfig: true,
      },
    }),
  ],
  trustedOrigins: ["chrome-extension://", "https://claude.ai", "https://api.anthropic.com"],
});

export type Auth = typeof auth;
