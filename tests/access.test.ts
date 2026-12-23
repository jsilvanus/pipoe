process.env["NODE_ENV"] = "test";
import assert from "node:assert/strict";
import test from "node:test";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { decide, readAccessKeys, readEnforceMode, routeLevel } from "../src/access.js";

const KEYS = {
  PIPOE_KEY_VIEW: "key-view",
  PIPOE_KEY_CONTENT_CREATION: "key-content",
  PIPOE_KEY_OPERATE: "key-operate",
  PIPOE_KEY_SETUP: "key-setup",
  PIPOE_KEY_ADMIN: "key-admin",
};

function appFor(mode: string | undefined, extra: Record<string, string> = {}) {
  const env: Record<string, string> = { PIPOE_MODE: "simulation", ...KEYS, ...extra };
  if (mode !== undefined) env.PIPOE_ACCESS_ENFORCE = mode;
  return buildApp(loadConfig(env)).app;
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

test("pipoe access: flag, keys and classes", () => {
  assert.equal(readEnforceMode({}, "PIPOE"), "off");
  assert.equal(readAccessKeys(KEYS, "PIPOE").length, 5);
  assert.equal(routeLevel("POST", "/api/v1/poe/ports/:port/power"), "setup");
  assert.equal(routeLevel("GET", "/api/v1/poe"), "view");
  assert.equal(decide("POST", "/api/v1/poe/ports/:port/cycle", "Bearer key-operate", readAccessKeys(KEYS, "PIPOE")).status, 403);
});

test("pipoe access off: no token needed, as before", async (t) => {
  const app = appFor(undefined);
  t.after(() => app.close());
  const res = await app.inject({ method: "GET", url: "/api/v1/poe" });
  assert.equal(res.statusCode, 200);
});

test("pipoe access log: refused requests are still served", async (t) => {
  const app = appFor("log");
  t.after(() => app.close());
  const res = await app.inject({ method: "GET", url: "/api/v1/poe" });
  assert.equal(res.statusCode, 200);
});

test("pipoe access on: levels enforced, health and openapi open", async (t) => {
  const app = appFor("on");
  t.after(() => app.close());
  assert.equal((await app.inject({ method: "GET", url: "/health" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/openapi.json" })).statusCode, 200);
  assert.equal((await app.inject({ method: "GET", url: "/api/v1/poe" })).statusCode, 401);
  assert.equal((await app.inject({ method: "GET", url: "/api/v1/poe", headers: bearer("key-view") })).statusCode, 200);
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/poe/ports/1/cycle" })).statusCode, 401);
  assert.equal((await app.inject({ method: "POST", url: "/api/v1/poe/ports/1/cycle", headers: bearer("key-operate") })).statusCode, 403);
  // The port is unlisted, so the service itself may refuse; what matters is that the access check let the call through.
  const ok = await app.inject({ method: "POST", url: "/api/v1/poe/ports/1/power", headers: bearer("key-setup"), payload: { on: true } });
  assert.notEqual(ok.statusCode, 401);
  assert.notEqual(JSON.parse(ok.payload).error, "Forbidden");
});

test("pipoe access on: the legacy key no longer grants access", async (t) => {
  const app = appFor("on", { PIPOE_API_KEY: "legacy" });
  t.after(() => app.close());
  assert.equal((await app.inject({ method: "GET", url: "/api/v1/poe", headers: bearer("legacy") })).statusCode, 401);
});
