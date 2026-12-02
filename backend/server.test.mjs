import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createServer, _internals, _resetSessionsForTests } from "./server.mjs";

const originalGlobalFetch = globalThis.fetch;

function withServer() {
  const server = createServer();
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function request(server, method, path, { headers = {}, body } = {}) {
  const port = server.address().port;
  const response = await originalGlobalFetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "manual"
  });
  const text = await response.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { response, text, json };
}

test.beforeEach(() => {
  _resetSessionsForTests();
  _internals.config.appId = "1202049149157359";
  _internals.config.appSecret = "secret";
  _internals.config.configId = "1133040566387475";
  _internals.config.redirectUri = "https://instanotify-backend.onrender.com/v1/oauth/callback";
});

test("GET /health returns ok", async () => {
  const server = await withServer();
  try {
    const { response, json } = await request(server, "GET", "/health");
    assert.equal(response.status, 200);
    assert.deepEqual(json, { status: "ok" });
  } finally { server.close(); }
});

test("GET /v1/oauth/callback redirects to app deep link preserving params", async () => {
  const server = await withServer();
  try {
    const { response } = await request(server, "GET", "/v1/oauth/callback?code=abc&state=xyz&error_description=oops");
    assert.equal(response.status, 302);
    const location = response.headers.get("location");
    assert.ok(location?.startsWith("instanotify://oauth/callback?"));
    assert.ok(location.includes("code=abc"));
    assert.ok(location.includes("state=xyz"));
    assert.ok(location.includes("error_description=oops"));
  } finally { server.close(); }
});

test("POST /v1/oauth/exchange performs Unified Login exchange and account discovery (mocked)", async () => {
  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), options });
    const u = String(url);
    if (u.startsWith("https://graph.facebook.com/v27.0/oauth/access_token?")) {
      const parsed = new URL(u);
      assert.equal(parsed.searchParams.get("client_id"), "1202049149157359");
      assert.equal(parsed.searchParams.get("client_secret"), "secret");
      assert.equal(parsed.searchParams.get("code"), "auth-code");
      assert.equal(parsed.searchParams.get("redirect_uri"), "https://instanotify-backend.onrender.com/v1/oauth/callback");
      return new Response(JSON.stringify({ access_token: "SUAT", expires_in: 5184000 }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.startsWith("https://graph.facebook.com/v27.0/me?")) {
      return new Response(JSON.stringify({ id: "biz-user", client_business_id: "biz-123" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.startsWith("https://graph.facebook.com/v27.0/me/assigned_instagram_accounts?")) {
      return new Response(JSON.stringify({ data: [{ id: "17841445909504305", username: "manku_sri" }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  };
  const server = await withServer();
  try {
    const { response, json } = await request(server, "POST", "/v1/oauth/exchange", {
      headers: { "Content-Type": "application/json" },
      body: { code: "auth-code", redirect_uri: "https://instanotify-backend.onrender.com/v1/oauth/callback", state: "s" }
    });
    assert.equal(response.status, 200);
    assert.equal(json.ig_user_id, "17841445909504305");
    assert.equal(json.refresh_token, null);
    assert.ok(json.access_token.startsWith("inb_"));
    assert.ok(calls.some(c => c.url.includes("/oauth/access_token?")));
  } finally {
    global.fetch = originalFetch;
    server.close();
  }
});

test("POST /v1/oauth/refresh rejects non-refreshable SUAT sessions", async () => {
  const server = await withServer();
  try {
    const { response, json } = await request(server, "POST", "/v1/oauth/refresh", {
      headers: { "Content-Type": "application/json" },
      body: { refresh_token: "inbr_missing" }
    });
    assert.equal(response.status, 401);
    assert.match(json.error.message, /Reconnect/);
  } finally { server.close(); }
});

test("POST /v1/oauth/exchange returns 400 for missing authorization code", async () => {
  const server = await withServer();
  try {
    const { response, json } = await request(server, "POST", "/v1/oauth/exchange", {
      headers: { "Content-Type": "application/json" },
      body: { redirect_uri: "https://instanotify-backend.onrender.com/v1/oauth/callback", state: "s" }
    });
    assert.equal(response.status, 400);
    assert.equal(json.error.message, "Missing authorization code.");
  } finally { server.close(); }
});

test("POST /v1/oauth/exchange returns 400 for redirect URI mismatch", async () => {
  const server = await withServer();
  try {
    const { response, json } = await request(server, "POST", "/v1/oauth/exchange", {
      headers: { "Content-Type": "application/json" },
      body: { code: "abc", redirect_uri: "https://evil.example/callback", state: "s" }
    });
    assert.equal(response.status, 400);
    assert.equal(json.error.message, "Redirect URI mismatch.");
  } finally { server.close(); }
});

test("POST /v1/oauth/exchange surfaces Meta 400 error safely", async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://graph.facebook.com/v27.0/oauth/access_token?")) {
      return new Response(JSON.stringify({ error: { message: "Invalid verification code format.", type: "OAuthException", code: 100 } }), {
        status: 400,
        headers: { "Content-Type": "application/json" }
      });
    }
    return new Response("not found", { status: 404 });
  };
  const server = await withServer();
  try {
    const { response, json } = await request(server, "POST", "/v1/oauth/exchange", {
      headers: { "Content-Type": "application/json" },
      body: { code: "bad-code", redirect_uri: "https://instanotify-backend.onrender.com/v1/oauth/callback", state: "s" }
    });
    assert.equal(response.status, 400);
    assert.equal(json.error.message, "Invalid verification code format.");
  } finally {
    global.fetch = originalFetch;
    server.close();
  }
});

test("POST /v1/oauth/exchange returns 400 when no assigned Instagram account", async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://graph.facebook.com/v27.0/oauth/access_token?")) {
      return new Response(JSON.stringify({ access_token: "SUAT", expires_in: 5184000 }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.startsWith("https://graph.facebook.com/v27.0/me?")) {
      return new Response(JSON.stringify({ id: "biz-user", client_business_id: "biz-123" }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    if (u.startsWith("https://graph.facebook.com/v27.0/me/assigned_instagram_accounts?")) {
      return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "Content-Type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  };
  const server = await withServer();
  try {
    const { response, json } = await request(server, "POST", "/v1/oauth/exchange", {
      headers: { "Content-Type": "application/json" },
      body: { code: "auth-code", redirect_uri: "https://instanotify-backend.onrender.com/v1/oauth/callback", state: "s" }
    });
    assert.equal(response.status, 400);
    assert.equal(json.error.message, "No authorized Instagram professional account was assigned to this login.");
  } finally {
    global.fetch = originalFetch;
    server.close();
  }
});

test("POST /v1/accounts/verify matches assigned account case-insensitively (mocked)", async () => {
  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    const u = String(url);
    if (u.startsWith("https://graph.facebook.com/v27.0/oauth/access_token?")) return new Response(JSON.stringify({ access_token: "SUAT" }), { status: 200, headers: { "Content-Type": "application/json" } });
    if (u.startsWith("https://graph.facebook.com/v27.0/me?")) return new Response(JSON.stringify({ id: "biz-user", client_business_id: "biz-123" }), { status: 200, headers: { "Content-Type": "application/json" } });
    if (u.startsWith("https://graph.facebook.com/v27.0/me/assigned_instagram_accounts?")) return new Response(JSON.stringify({ data: [{ id: "17841445909504305", username: "manku_sri" }] }), { status: 200, headers: { "Content-Type": "application/json" } });
    if (u.startsWith("https://graph.facebook.com/v27.0/17841445909504305?")) return new Response(JSON.stringify({ id: "17841445909504305", username: "manku_sri", name: "Manku Sri", profile_picture_url: "https://example.test/pic.jpg" }), { status: 200, headers: { "Content-Type": "application/json" } });
    return new Response("not found", { status: 404 });
  };
  const server = await withServer();
  try {
    const ex = await request(server, "POST", "/v1/oauth/exchange", { headers: { "Content-Type": "application/json" }, body: { code: "auth-code", redirect_uri: "https://instanotify-backend.onrender.com/v1/oauth/callback" } });
    const token = ex.json.access_token;
    const { response, json } = await request(server, "POST", "/v1/accounts/verify", {
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: { username: "@MANKU_SRI" }
    });
    assert.equal(response.status, 200);
    assert.equal(json.supported, true);
    assert.equal(json.ig_user_id, "17841445909504305");
  } finally { global.fetch = originalFetch; server.close(); }
});
