import http from "node:http";
import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

function loadDotEnv() {
  const path = new URL("./.env", import.meta.url);
  if (!existsSync(path)) return;
  const text = readFileSync(path, "utf8");
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const separator = trimmed.indexOf("=");
    if (separator < 1) continue;
    const key = trimmed.slice(0, separator).trim();
    let value = trimmed.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = value;
  }
}

loadDotEnv();

const config = {
  port: Number(process.env.PORT || 8787),
  appId: process.env.META_APP_ID || "",
  appSecret: process.env.META_APP_SECRET || "",
  configId: process.env.META_CONFIG_ID || "",
  redirectUri: process.env.OAUTH_REDIRECT_URI || ""
};

const sessions = new Map();
const graphBase = "https://graph.facebook.com/v27.0";

function json(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

async function readJson(req) {
  const text = await new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) reject(new Error("Request body too large."));
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
  if (!text.trim()) return {};
  return JSON.parse(text);
}

function bearer(req) {
  const header = req.headers.authorization || "";
  return header.startsWith("Bearer ") ? header.slice(7).trim() : null;
}

function brokerSession(req, res) {
  const token = bearer(req);
  const session = token ? sessions.get(token) : null;
  if (!session) {
    json(res, 401, { error: { message: "Missing or invalid broker access token." } });
    return null;
  }
  if (session.expiresAt <= Date.now()) {
    sessions.delete(token);
    json(res, 401, { error: { message: "Broker access token expired; refresh or reconnect." } });
    return null;
  }
  return { token, session };
}

async function graph(path, params, providerToken) {
  const url = new URL(`${graphBase}/${path}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
  }
  if (providerToken) url.searchParams.set("access_token", providerToken);

  const response = await fetch(url, { method: "GET", headers: { Accept: "application/json" } });
  const text = await response.text();
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  if (!response.ok) {
    const error = new Error(body?.error?.message || `Graph API request failed (${response.status}).`);
    error.status = response.status;
    error.code = body?.error?.code;
    error.type = body?.error?.type;
    throw error;
  }
  return body;
}

function reasonFor(error) {
  const code = error?.code;
  if (code === 190) return "The authorization expired or was revoked. Reconnect the account.";
  if (error?.status === 400 || error?.status === 403) {
    return "This account cannot be monitored with the authorized Instagram assets.";
  }
  return error?.message || "Official API request failed.";
}

function mapMedia(item) {
  return {
    id: item.id,
    media_type: item.media_type || "UNKNOWN",
    caption: item.caption ?? null,
    thumbnail_url: item.thumbnail_url ?? null,
    media_url: item.media_url ?? null,
    timestamp: item.timestamp ?? null,
    permalink: item.permalink ?? null
  };
}

function mapProfile(profile) {
  if (!profile) return null;
  return {
    username: profile.username ?? null,
    display_name: profile.name ?? null,
    profile_picture_url: profile.profile_picture_url ?? null,
    ig_user_id: profile.id ?? null
  };
}

async function discoverAssignedAccounts(providerToken) {
  const data = await graph("me/assigned_instagram_accounts", { fields: "id,username" }, providerToken);
  return Array.isArray(data?.data) ? data.data.filter((item) => item?.id) : [];
}

function selectAssignedAccount(accounts, hint) {
  if (!accounts.length) return null;
  if (hint) {
    const byId = accounts.find((item) => String(item.id) === String(hint));
    if (byId) return byId;
  }
  return accounts[0];
}

async function resolveIgUserId(providerToken, hint, session) {
  if (hint) return String(hint);
  if (session?.igUserId) return String(session.igUserId);
  const accounts = await discoverAssignedAccounts(providerToken);
  const selected = selectAssignedAccount(accounts, null);
  if (selected?.id) {
    session.igUserId = String(selected.id);
    session.assignedInstagramAccountIds = accounts.map((item) => String(item.id));
  }
  return selected?.id ? String(selected.id) : null;
}

async function profileFor(igUserId, providerToken) {
  const profile = await graph(igUserId, { fields: "id,username,name,profile_picture_url" }, providerToken);
  const first = Array.isArray(profile?.data) ? profile.data[0] : profile;
  return mapProfile(first);
}

function normalizeExpiresIn(expiresIn) {
  const value = Number(expiresIn);
  if (Number.isFinite(value) && value > 0) return value;
  return 60 * 60 * 24 * 365 * 10;
}

function newBrokerSession({ providerToken, igUserId, expiresIn, tokenType = "SUAT", refreshToken = null, assignedInstagramAccountIds = [], clientBusinessId = null }) {
  const token = `inb_${crypto.randomBytes(32).toString("base64url")}`;
  sessions.set(token, {
    providerToken,
    igUserId: igUserId ? String(igUserId) : null,
    refreshToken,
    tokenType,
    clientBusinessId,
    assignedInstagramAccountIds,
    configId: config.configId || null,
    expiresAt: Date.now() + normalizeExpiresIn(expiresIn) * 1000
  });
  return {
    access_token: token,
    refresh_token: refreshToken,
    ig_user_id: igUserId ? String(igUserId) : null,
    expires_in: normalizeExpiresIn(expiresIn)
  };
}

function safeOAuthDiagnostic(body) {
  return {
    hasCode: typeof body?.code === "string" && body.code.length > 0,
    hasState: typeof body?.state === "string" && body.state.length > 0,
    hasRedirectUri: typeof body?.redirect_uri === "string" && body.redirect_uri.length > 0,
    redirectUriMatchesConfigured: !config.redirectUri || body?.redirect_uri === config.redirectUri
  };
}

function logOAuthExchange(event, details = {}) {
  console.info(`[oauth-exchange] ${event}`, details);
}

async function exchangeCode(body) {
  logOAuthExchange("request-received", safeOAuthDiagnostic(body));

  if (!body.code) {
    logOAuthExchange("validation-failed", { reason: "missing_code" });
    throw Object.assign(new Error("Missing authorization code."), { status: 400 });
  }
  const redirectUri = config.redirectUri || body.redirect_uri;
  if (!redirectUri) {
    logOAuthExchange("validation-failed", { reason: "missing_redirect_uri" });
    throw Object.assign(new Error("Missing redirect URI."), { status: 400 });
  }
  if (config.redirectUri && body.redirect_uri && body.redirect_uri !== config.redirectUri) {
    logOAuthExchange("validation-failed", { reason: "redirect_uri_mismatch" });
    throw Object.assign(new Error("Redirect URI mismatch."), { status: 400 });
  }
  if (!config.appId || !config.appSecret) {
    logOAuthExchange("configuration-failed", { reason: "missing_meta_credentials" });
    throw Object.assign(new Error("Meta app credentials are not configured."), { status: 500 });
  }

  const params = new URLSearchParams({
    client_id: config.appId,
    client_secret: config.appSecret,
    code: String(body.code),
    redirect_uri: redirectUri
  });
  const exchangeUrl = `${graphBase}/oauth/access_token?${params.toString()}`;
  const response = await fetch(exchangeUrl, { method: "GET", headers: { Accept: "application/json" } });
  const text = await response.text();
  let payload = {};
  try {
    payload = text ? JSON.parse(text) : {};
  } catch {
    payload = {};
  }
  if (!response.ok) {
    const metaCode = payload?.error?.code;
    const metaType = payload?.error?.type;
    const metaMessage = payload?.error?.message || "Meta code exchange failed.";
    logOAuthExchange("meta-exchange-failed", {
      httpStatus: response.status,
      metaCode: metaCode ?? null,
      metaType: metaType ?? null,
      metaMessage
    });
    const error = new Error(metaMessage);
    error.status = response.status;
    error.code = metaCode;
    error.type = metaType;
    throw error;
  }
  const providerToken = payload?.access_token;
  if (!providerToken) {
    logOAuthExchange("meta-exchange-invalid-response", { reason: "missing_access_token" });
    throw Object.assign(new Error("Meta did not return an access token."), { status: 502 });
  }

  let clientBusinessId = null;
  try {
    const me = await graph("me", { fields: "client_business_id,id" }, providerToken);
    clientBusinessId = me?.client_business_id ?? null;
  } catch (error) {
    logOAuthExchange("client-business-lookup-failed", {
      httpStatus: error?.status ?? null,
      metaCode: error?.code ?? null
    });
    clientBusinessId = null;
  }

  let accounts = [];
  try {
    accounts = await discoverAssignedAccounts(providerToken);
  } catch (error) {
    logOAuthExchange("assigned-accounts-failed", {
      httpStatus: error?.status ?? null,
      metaCode: error?.code ?? null,
      metaType: error?.type ?? null,
      metaMessage: error?.message ?? "Assigned account lookup failed."
    });
    throw error;
  }
  const selected = selectAssignedAccount(accounts, null);
  if (!selected?.id) {
    logOAuthExchange("validation-failed", { reason: "no_assigned_instagram_account" });
    throw Object.assign(new Error("No authorized Instagram professional account was assigned to this login."), { status: 400 });
  }

  logOAuthExchange("success", {
    assignedAccountCount: accounts.length,
    hasClientBusinessId: Boolean(clientBusinessId)
  });

  return newBrokerSession({
    providerToken,
    igUserId: selected.id,
    expiresIn: payload?.expires_in,
    tokenType: "SUAT",
    refreshToken: null,
    assignedInstagramAccountIds: accounts.map((item) => String(item.id)),
    clientBusinessId
  });
}

async function refreshToken(body) {
  if (!body.refresh_token) throw Object.assign(new Error("Missing refresh token."), { status: 400 });
  const previous = [...sessions.entries()].find(([, session]) => session.refreshToken === body.refresh_token);
  if (!previous) {
    throw Object.assign(new Error("Invalid or expired refresh token. Reconnect the account."), { status: 401 });
  }
  throw Object.assign(new Error("This connection does not support Instagram token refresh. Reconnect the account."), { status: 401 });
}

async function media(req, res, url) {
  const auth = brokerSession(req, res);
  if (!auth) return;
  const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 10));
  const igUserId = await resolveIgUserId(auth.session.providerToken, url.searchParams.get("igUserId") || auth.session.igUserId, auth.session)
    .catch(() => null);

  if (!igUserId) {
    json(res, 200, {
      media: [],
      profile: null,
      supported: false,
      reason: "Could not resolve an authorized professional Instagram account."
    });
    return;
  }

  try {
    const [result, profile] = await Promise.all([
      graph(`${igUserId}/media`, {
        fields: "id,media_type,caption,thumbnail_url,media_url,timestamp,permalink",
        limit
      }, auth.session.providerToken),
      profileFor(igUserId, auth.session.providerToken).catch(() => null)
    ]);
    json(res, 200, {
      media: (result.data || []).map(mapMedia),
      profile,
      supported: true,
      reason: null
    });
  } catch (error) {
    if ([400, 401, 403].includes(error.status)) {
      json(res, 200, { media: [], profile: null, supported: false, reason: reasonFor(error) });
      return;
    }
    json(res, 502, { error: { message: reasonFor(error) } });
  }
}

async function verify(req, res) {
  const auth = brokerSession(req, res);
  if (!auth) return;
  const body = await readJson(req);
  const username = String(body.username || "").trim().replace(/^@/, "");
  if (!username) {
    json(res, 400, { error: { message: "Missing username." } });
    return;
  }

  try {
    const accounts = await discoverAssignedAccounts(auth.session.providerToken);
    const match = accounts.find((item) => String(item.username || "").toLowerCase() === username.toLowerCase());
    if (!match?.id) {
      json(res, 200, {
        username,
        display_name: null,
        profile_picture_url: null,
        ig_user_id: null,
        supported: false,
        reason: "The connected Instagram account is not among the authorized assigned accounts."
      });
      return;
    }
    const profile = await profileFor(match.id, auth.session.providerToken).catch(() => mapProfile(match));
    json(res, 200, {
      username: profile?.username || match.username,
      display_name: profile?.display_name ?? null,
      profile_picture_url: profile?.profile_picture_url ?? null,
      ig_user_id: profile?.ig_user_id || String(match.id),
      supported: true,
      reason: null
    });
  } catch (error) {
    json(res, 200, {
      username,
      display_name: null,
      profile_picture_url: null,
      ig_user_id: null,
      supported: false,
      reason: reasonFor(error)
    });
  }
}

export async function handleRequest(req, res) {
  try {
    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    if (req.method === "GET" && url.pathname === "/health") {
      json(res, 200, { status: "ok" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/oauth/callback") {
      const appRedirect = new URL("instanotify://oauth/callback");
      for (const key of ["code", "state", "error", "error_reason", "error_description"]) {
        const value = url.searchParams.get(key);
        if (value) appRedirect.searchParams.set(key, value);
      }
      res.writeHead(302, {
        Location: appRedirect.toString(),
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer"
      });
      res.end();
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/oauth/exchange") {
      logOAuthExchange("route-hit", { method: req.method, path: url.pathname });
      json(res, 200, await exchangeCode(await readJson(req)));
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/oauth/refresh") {
      json(res, 200, await refreshToken(await readJson(req)));
      return;
    }
    if (req.method === "GET" && url.pathname === "/v1/media") {
      await media(req, res, url);
      return;
    }
    if (req.method === "POST" && url.pathname === "/v1/accounts/verify") {
      await verify(req, res);
      return;
    }
    json(res, 404, { error: { message: "Not found." } });
  } catch (error) {
    if (error?.status && error.status < 500) {
      json(res, error.status, { error: { message: error.message } });
      return;
    }
    console.error(`Broker error: ${error?.message || "unknown error"}`);
    json(res, 500, { error: { message: "Broker request failed." } });
  }
}

export function createServer() {
  return http.createServer(handleRequest);
}

export function _resetSessionsForTests() {
  sessions.clear();
}

export const _internals = {
  config,
  sessions,
  exchangeCode,
  refreshToken,
  media,
  verify,
  discoverAssignedAccounts,
  selectAssignedAccount,
  normalizeExpiresIn
};

const isMain =
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1]);
if (isMain) {
  if (!config.appId || !config.appSecret) {
    console.warn("META_APP_ID and META_APP_SECRET are not set; OAuth endpoints will fail until configured.");
  }
  const server = createServer();
  server.listen(config.port, () => {
    console.log(`InstaNotify broker reference listening on http://localhost:${config.port}`);
  });
}
