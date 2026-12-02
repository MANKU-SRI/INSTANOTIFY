import http from "node:http";
import crypto from "node:crypto";
import { existsSync, readFileSync } from "node:fs";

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
  redirectUri: process.env.OAUTH_REDIRECT_URI || ""
};

const sessions = new Map();
const instagramAuthBase = "https://api.instagram.com";
const graphBase = "https://graph.instagram.com";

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

async function instagramPost(path, params) {
  const form = new FormData();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") form.set(key, String(value));
  }

  const response = await fetch(`${instagramAuthBase}/${path}`, {
    method: "POST",
    headers: { Accept: "application/json" },
    body: form
  });
  const text = await response.text();
  let body = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    body = {};
  }
  if (!response.ok) {
    const message = body?.error_message || body?.error?.message || `Instagram OAuth request failed (${response.status}).`;
    const error = new Error(message);
    error.status = response.status;
    error.code = body?.error?.code ?? body?.code;
    error.type = body?.error_type || body?.error?.type;
    throw error;
  }
  return body;
}

function reasonFor(error) {
  const code = error?.code;
  if (code === 190) return "The Instagram authorization expired. Reconnect the account.";
  if (error?.status === 400 || error?.status === 403) {
    return "This account cannot be monitored through the official Instagram API.";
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

async function resolveIgUserId(providerToken, hint) {
  if (hint) return hint;
  const me = await graph("me", { fields: "user_id,id,username" }, providerToken);
  const first = Array.isArray(me?.data) ? me.data[0] : me;
  return first?.user_id || first?.id || null;
}

async function profileFor(igUserId, providerToken) {
  const profile = await graph(igUserId, { fields: "id,user_id,username,name,profile_picture_url" }, providerToken);
  const first = Array.isArray(profile?.data) ? profile.data[0] : profile;
  return mapProfile(first);
}

function newBrokerSession(providerToken, igUserId, expiresIn) {
  const token = `inb_${crypto.randomBytes(32).toString("base64url")}`;
  const refreshToken = `inbr_${crypto.randomBytes(32).toString("base64url")}`;
  sessions.set(token, {
    providerToken,
    igUserId,
    refreshToken,
    expiresAt: Date.now() + expiresIn * 1000
  });
  return {
    access_token: token,
    refresh_token: refreshToken,
    ig_user_id: igUserId ?? null,
    expires_in: expiresIn
  };
}

async function exchangeCode(body) {
  if (!body.code) throw Object.assign(new Error("Missing authorization code."), { status: 400 });
  const redirectUri = config.redirectUri || body.redirect_uri;
  if (!redirectUri) throw Object.assign(new Error("Missing redirect URI."), { status: 400 });
  if (config.redirectUri && body.redirect_uri && body.redirect_uri !== config.redirectUri) {
    throw Object.assign(new Error("Redirect URI mismatch."), { status: 400 });
  }

  const shortLived = await instagramPost("oauth/access_token", {
    client_id: config.appId,
    client_secret: config.appSecret,
    grant_type: "authorization_code",
    redirect_uri: redirectUri,
    code: body.code
  });
  const shortLivedToken = shortLived?.data?.[0]?.access_token || shortLived?.access_token;
  if (!shortLivedToken) {
    throw Object.assign(new Error("Instagram did not return an access token."), { status: 502 });
  }
  const igUserId = shortLived?.data?.[0]?.user_id || shortLived?.user_id || null;

  const longLived = await graph("access_token", {
    grant_type: "ig_exchange_token",
    client_secret: config.appSecret,
    access_token: shortLivedToken
  });
  const providerToken = longLived.access_token || shortLivedToken;
  const expiresIn = Number(longLived.expires_in || 60 * 60 * 24 * 60);
  return newBrokerSession(providerToken, igUserId, expiresIn);
}

async function refreshToken(body) {
  if (!body.refresh_token) throw Object.assign(new Error("Missing refresh token."), { status: 400 });
  const previous = [...sessions.entries()].find(
    ([, session]) => session.refreshToken === body.refresh_token
  );
  if (!previous) {
    throw Object.assign(new Error("Invalid or expired refresh token. Reconnect the account."), {
      status: 401
    });
  }
  const refreshed = await graph("refresh_access_token", {
    grant_type: "ig_refresh_token",
    access_token: previous[1].providerToken
  });
  const providerToken = refreshed.access_token;
  if (!providerToken) {
    throw Object.assign(new Error("Instagram did not return a refreshed access token."), { status: 502 });
  }
  const expiresIn = Number(refreshed.expires_in || 60 * 60 * 24 * 60);
  const result = newBrokerSession(providerToken, previous[1].igUserId ?? null, expiresIn);
  sessions.delete(previous[0]);
  return result;
}

async function media(req, res, url) {
  const auth = brokerSession(req, res);
  if (!auth) return;
  const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit")) || 10));
  const igUserId = await resolveIgUserId(auth.session.providerToken, url.searchParams.get("igUserId") || auth.session.igUserId)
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
    const igUserId = await resolveIgUserId(auth.session.providerToken, auth.session.igUserId);
    const profile = await profileFor(igUserId, auth.session.providerToken);
    const matches = profile?.username?.toLowerCase() === username.toLowerCase();
    if (!matches) {
      json(res, 200, {
        username,
        display_name: null,
        profile_picture_url: null,
        ig_user_id: null,
        supported: false,
        reason: "The connected Instagram account does not match this username."
      });
      return;
    }
    json(res, 200, {
      username: profile.username,
      display_name: profile.display_name,
      profile_picture_url: profile.profile_picture_url,
      ig_user_id: profile.ig_user_id,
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

const server = http.createServer(async (req, res) => {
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
});

if (!config.appId || !config.appSecret) {
  console.warn("META_APP_ID and META_APP_SECRET (Instagram App ID/Secret) are not set; OAuth endpoints will fail until configured.");
}

server.listen(config.port, () => {
  console.log(`InstaNotify broker reference listening on http://localhost:${config.port}`);
});
