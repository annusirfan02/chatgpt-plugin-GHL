// OAuth 2.1 layer for the MCP endpoint, with Google as the login.
//
// Claude and ChatGPT discover this via the MCP auth spec, register themselves (dynamic client
// registration), send the user here to sign in, and then call /mcp with a bearer token that
// carries the user's Google email.
//
// Everything is stateless (signed tokens, no database), so it runs as-is on Vercel.

import crypto from "node:crypto";
import express from "express";

const AUTH_SECRET = process.env.AUTH_SECRET ?? "";
const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID ?? "";
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET ?? "";
const GOOGLE_AUTH_URL = process.env.GOOGLE_AUTH_URL ?? "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = process.env.GOOGLE_TOKEN_URL ?? "https://oauth2.googleapis.com/token";

const ACCESS_TTL = 60 * 60; // 1 hour
const REFRESH_TTL = 60 * 60 * 24 * 30; // 30 days
const CODE_TTL = 5 * 60;
const LOGIN_TTL = 10 * 60;

// ---------- who may sign in ----------

const list = (v?: string) =>
  (v ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean);

export function isAllowed(email: string): boolean {
  const e = email.toLowerCase();
  if ((process.env.ALLOW_ANY_GOOGLE_ACCOUNT ?? "").toLowerCase() === "true") return true;
  if (list(process.env.ALLOWED_EMAILS).includes(e)) return true;
  const domain = e.split("@")[1] ?? "";
  return list(process.env.ALLOWED_DOMAINS).includes(domain);
}

// ---------- tiny signed-token helpers (HMAC-SHA256) ----------

const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64url");
const hmac = (data: string) => crypto.createHmac("sha256", AUTH_SECRET).update(data).digest("base64url");

function sign(kind: string, payload: Record<string, unknown>, ttlSeconds: number): string {
  const body = b64(JSON.stringify({ ...payload, k: kind, exp: Math.floor(Date.now() / 1000) + ttlSeconds }));
  return `${body}.${hmac(`${kind}.${body}`)}`;
}

function verify<T = any>(kind: string, token: string | undefined): T | null {
  if (!token || !AUTH_SECRET) return null;
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const expected = hmac(`${kind}.${body}`);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString());
    if (p.k !== kind || typeof p.exp !== "number" || p.exp < Date.now() / 1000) return null;
    return p as T;
  } catch {
    return null;
  }
}

// ---------- helpers ----------

export function baseUrl(req: express.Request): string {
  if (process.env.PUBLIC_URL) return process.env.PUBLIC_URL.replace(/\/$/, "");
  const proto = (req.headers["x-forwarded-proto"] as string)?.split(",")[0] ?? req.protocol;
  const host = (req.headers["x-forwarded-host"] as string) ?? req.headers.host;
  return `${proto}://${host}`;
}

function oauthError(res: express.Response, status: number, error: string, description: string) {
  return res.status(status).json({ error, error_description: description });
}

function page(res: express.Response, status: number, title: string, message: string) {
  res
    .status(status)
    .type("html")
    .send(
      `<!doctype html><meta name=viewport content="width=device-width,initial-scale=1"><title>${title}</title>` +
        `<body style="font-family:system-ui;max-width:480px;margin:80px auto;padding:0 20px;color:#222">` +
        `<h2>${title}</h2><p>${message}</p></body>`,
    );
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function issueTokens(email: string, clientId: string, resource: string) {
  return {
    access_token: sign("at", { email, cid: clientId, aud: resource }, ACCESS_TTL),
    token_type: "Bearer",
    expires_in: ACCESS_TTL,
    refresh_token: sign("rt", { email, cid: clientId, aud: resource }, REFRESH_TTL),
    scope: "ghl.import",
  };
}

// ---------- bearer check for /mcp ----------

export interface AuthedUser {
  email: string;
}

/** Returns the signed-in user, or sends a 401/403 that tells Claude/ChatGPT how to sign in. */
export function requireUser(req: express.Request, res: express.Response): AuthedUser | null {
  const base = baseUrl(req);
  const challenge = `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`;
  const header = req.headers.authorization ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : undefined;
  const claims = verify<{ email: string }>("at", token);
  if (!claims) {
    res.set("WWW-Authenticate", challenge).status(401).json({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Sign in with Google to use this connector." },
      id: null,
    });
    return null;
  }
  if (!isAllowed(claims.email)) {
    res.status(403).json({
      jsonrpc: "2.0",
      error: { code: -32003, message: `${claims.email} no longer has access. Ask the owner to add you.` },
      id: null,
    });
    return null;
  }
  return { email: claims.email };
}

// ---------- OAuth routes ----------

export function authRouter(): express.Router {
  const r = express.Router();

  if (!AUTH_SECRET || AUTH_SECRET.length < 32) console.warn("WARNING: AUTH_SECRET must be set (32+ random characters).");
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) console.warn("WARNING: GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET not set.");

  // RFC 9728: where the MCP resource says its login lives.
  const protectedResource = (req: express.Request, res: express.Response) => {
    const base = baseUrl(req);
    res.json({
      resource: `${base}/mcp`,
      authorization_servers: [base],
      scopes_supported: ["ghl.import"],
      bearer_methods_supported: ["header"],
    });
  };
  r.get("/.well-known/oauth-protected-resource", protectedResource);
  r.get("/.well-known/oauth-protected-resource/mcp", protectedResource);

  // RFC 8414: authorization server metadata.
  const asMetadata = (req: express.Request, res: express.Response) => {
    const base = baseUrl(req);
    res.json({
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "client_secret_post", "client_secret_basic"],
      scopes_supported: ["ghl.import"],
    });
  };
  r.get("/.well-known/oauth-authorization-server", asMetadata);
  r.get("/.well-known/oauth-authorization-server/mcp", asMetadata);
  r.get("/.well-known/openid-configuration", asMetadata);

  // RFC 7591: dynamic client registration. The client_id itself is a signed record of the
  // client's redirect URIs, so nothing needs to be stored.
  r.post("/register", (req, res) => {
    const uris: unknown = req.body?.redirect_uris;
    if (!Array.isArray(uris) || uris.length === 0 || !uris.every((u) => typeof u === "string" && /^https?:\/\//.test(u)))
      return oauthError(res, 400, "invalid_redirect_uri", "redirect_uris must be a non-empty list of URLs");
    const name = String(req.body?.client_name ?? "MCP client").slice(0, 100);
    const clientId = sign("client", { ru: uris, n: name }, 60 * 60 * 24 * 365 * 5);
    const method = req.body?.token_endpoint_auth_method ?? "none";
    const out: Record<string, unknown> = {
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: name,
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: method,
    };
    if (method !== "none") {
      out.client_secret = hmac(`secret.${clientId}`);
      out.client_secret_expires_at = 0;
    }
    res.status(201).json(out);
  });

  // Step 1: Claude/ChatGPT sends the user here. We bounce them to Google.
  r.get("/authorize", (req, res) => {
    const q = req.query as Record<string, string>;
    const client = verify<{ ru: string[]; n: string }>("client", q.client_id);
    if (!client) return page(res, 400, "Connection error", "Unknown app. Remove the connector and add it again.");
    if (!q.redirect_uri || !client.ru.includes(q.redirect_uri))
      return page(res, 400, "Connection error", "The app's redirect address doesn't match its registration.");
    const back = new URL(q.redirect_uri);
    const fail = (error: string, desc: string) => {
      back.searchParams.set("error", error);
      back.searchParams.set("error_description", desc);
      if (q.state) back.searchParams.set("state", q.state);
      return res.redirect(back.toString());
    };
    if (q.response_type !== "code") return fail("unsupported_response_type", "Only response_type=code is supported");
    if (!q.code_challenge || (q.code_challenge_method ?? "S256") !== "S256")
      return fail("invalid_request", "PKCE with S256 is required");

    const base = baseUrl(req);
    const login = sign(
      "login",
      {
        cid: q.client_id,
        ru: q.redirect_uri,
        st: q.state ?? "",
        cc: q.code_challenge,
        res: q.resource || `${base}/mcp`,
      },
      LOGIN_TTL,
    );
    const google = new URL(GOOGLE_AUTH_URL);
    google.searchParams.set("client_id", GOOGLE_CLIENT_ID);
    google.searchParams.set("redirect_uri", `${base}/oauth/google/callback`);
    google.searchParams.set("response_type", "code");
    google.searchParams.set("scope", "openid email");
    google.searchParams.set("state", login);
    google.searchParams.set("prompt", "select_account");
    res.redirect(google.toString());
  });

  // Step 2: Google sends the user back. We learn their email and hand a code to Claude/ChatGPT.
  r.get("/oauth/google/callback", async (req, res) => {
    const q = req.query as Record<string, string>;
    const login = verify<{ cid: string; ru: string; st: string; cc: string; res: string }>("login", q.state);
    if (!login) return page(res, 400, "Sign-in expired", "Please go back to Claude or ChatGPT and try connecting again.");
    const back = new URL(login.ru);
    if (login.st) back.searchParams.set("state", login.st);
    if (q.error || !q.code) {
      back.searchParams.set("error", "access_denied");
      return res.redirect(back.toString());
    }

    let email = "";
    try {
      const tokenRes = await fetch(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code: q.code,
          client_id: GOOGLE_CLIENT_ID,
          client_secret: GOOGLE_CLIENT_SECRET,
          redirect_uri: `${baseUrl(req)}/oauth/google/callback`,
          grant_type: "authorization_code",
        }),
      });
      const data: any = await tokenRes.json();
      if (!tokenRes.ok || !data.id_token) throw new Error(data.error_description ?? data.error ?? "no id_token");
      // The ID token came straight from Google over TLS, so its claims can be read directly.
      const claims = JSON.parse(Buffer.from(String(data.id_token).split(".")[1], "base64url").toString());
      if (claims.aud !== GOOGLE_CLIENT_ID) throw new Error("ID token audience mismatch");
      if (!claims.email || claims.email_verified === false) throw new Error("Google account has no verified email");
      email = String(claims.email).toLowerCase();
    } catch (e: any) {
      console.error("Google sign-in failed:", e?.message ?? e);
      return page(res, 502, "Google sign-in failed", "Something went wrong talking to Google. Please try again.");
    }

    if (!isAllowed(email)) {
      console.log(`[auth] blocked sign-in from ${email}`);
      return page(
        res,
        403,
        "Access not allowed",
        `<b>${esc(email)}</b> isn't on the list of people allowed to import into this GoHighLevel account. ` +
          `Ask the owner to add your email, then connect again.`,
      );
    }

    console.log(`[auth] signed in ${email}`);
    const code = sign("code", { email, cid: login.cid, ru: login.ru, cc: login.cc, res: login.res }, CODE_TTL);
    back.searchParams.set("code", code);
    res.redirect(back.toString());
  });

  // Step 3: Claude/ChatGPT exchanges the code (or a refresh token) for an access token.
  r.post("/token", (req, res) => {
    const b = req.body ?? {};
    let clientId: string | undefined = b.client_id;
    let clientSecret: string | undefined = b.client_secret;
    const basic = req.headers.authorization;
    if (basic?.startsWith("Basic ")) {
      const [id, secret] = Buffer.from(basic.slice(6), "base64").toString().split(":");
      clientId = decodeURIComponent(id ?? "");
      clientSecret = decodeURIComponent(secret ?? "");
    }
    if (!verify("client", clientId)) return oauthError(res, 401, "invalid_client", "Unknown client");
    if (clientSecret && clientSecret !== hmac(`secret.${clientId}`))
      return oauthError(res, 401, "invalid_client", "Bad client secret");

    if (b.grant_type === "authorization_code") {
      const code = verify<{ email: string; cid: string; ru: string; cc: string; res: string }>("code", b.code);
      if (!code || code.cid !== clientId) return oauthError(res, 400, "invalid_grant", "Code is invalid or expired");
      if (b.redirect_uri && b.redirect_uri !== code.ru) return oauthError(res, 400, "invalid_grant", "redirect_uri mismatch");
      const challenge = crypto.createHash("sha256").update(String(b.code_verifier ?? "")).digest("base64url");
      if (challenge !== code.cc) return oauthError(res, 400, "invalid_grant", "PKCE verification failed");
      if (!isAllowed(code.email)) return oauthError(res, 400, "invalid_grant", "Access revoked");
      return res.json(issueTokens(code.email, clientId!, code.res));
    }

    if (b.grant_type === "refresh_token") {
      const rt = verify<{ email: string; cid: string; aud: string }>("rt", b.refresh_token);
      if (!rt || rt.cid !== clientId) return oauthError(res, 400, "invalid_grant", "Refresh token is invalid or expired");
      if (!isAllowed(rt.email)) return oauthError(res, 400, "invalid_grant", "Access revoked");
      return res.json(issueTokens(rt.email, clientId!, rt.aud));
    }

    return oauthError(res, 400, "unsupported_grant_type", "Use authorization_code or refresh_token");
  });

  return r;
}
