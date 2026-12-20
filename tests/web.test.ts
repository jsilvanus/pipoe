process.env["NODE_ENV"] = "test";
import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { PoeService } from "../src/poe-service.js";
import { buildPoeForm, isLoginPage, parseCableTest, parsePoePage, WebSwitch, type HttpRequest } from "../src/web-switch.js";

/** Script block of the PoE Configuration page (cmd=9216) as firmware 2.305b251017 serves it. */
function poePage(over: Partial<Record<string, number[]>> = {}): string {
  const arr = (name: string, def: number[]) => `var ${name} = new Array(${(over[name] ?? def).join(",")});`;
  const z = Array(16).fill(0);
  return `<script>
var numPorts = 16;
var powerBudget = 220;
var poeAdmin = 0;
var poeMode = 1;
${arr("poeEnabled", Array(16).fill(1))}
${arr("poeProfile", z)}
${arr("poePriority", [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 2, 0])}
${arr("poeAllocation", Array(16).fill(300))}
${arr("poeForce", z)}
${arr("poeDelivering", [0, 0, 0, 38, 0, 0, 76, 0, 0, 0, 0, 0, 0, 250, 7, 0])}
${arr("poeConsumption", [0, 0, 0, 2000, 0, 0, 4000, 0, 0, 0, 0, 0, 0, 13000, 400, 0])}
${arr("poeClass", [9, 9, 9, 3, 9, 9, 0, 9, 9, 9, 9, 9, 9, 4, 4, 9])}
${arr("poeExtend", z)}
</script>
<input type="text" name="opt" id="opt" value="110" maxlength="3" size="5">
<input type="hidden" name="cmd" value="9217">`;
}

const LOGIN_REDIRECT = `<script>top.location.replace("/cgi-bin/dispatcher.cgi?cmd=11")</script>`;

test("parsePoePage reads the per-port arrays", () => {
  const p = parsePoePage(poePage(), 16);
  assert.equal(p.adminEnabled, true);
  assert.equal(p.budgetW, 220);
  assert.equal(p.temperatureThreshold, "110");
  assert.equal(p.consumptionMw[13], 13000);
  assert.equal(p.pdClass[13], 4);
  assert.equal(p.force?.length, 16);
  assert.throws(() => parsePoePage(LOGIN_REDIRECT, 16), /no poeAdmin/);
  assert.throws(() => parsePoePage(poePage({ poeEnabled: [1, 1] }), 16), /poeEnabled has 2 entries/);
});

test("the PoE form changes only the one port and replays everything else", () => {
  const page = parsePoePage(poePage(), 16);
  const form = buildPoeForm(page, 16, 14, false);
  assert.equal(form["poe_en_13"], "0");
  for (let i = 0; i < 16; i++) if (i !== 13) assert.equal(form[`poe_en_${i}`], "1");
  assert.equal(form["poe_priority_13"], "1");
  assert.equal(form["poe_priority_14"], "2");
  assert.equal(form["poe_allocation_0"], "30");
  assert.equal(form["poeForce_5"], "0");
  assert.equal(form["poeExtend_5"], "0");
  assert.deepEqual([form["enAdmin"], form["poeMode"], form["opt"], form["cmd"]], ["0", "1", "110", "9217"]);
  // 3 globals + cmd + 6 fields per port
  assert.equal(Object.keys(form).length, 4 + 16 * 6);
});

test("login pages are recognised", () => {
  assert.ok(isLoginPage(LOGIN_REDIRECT));
  assert.ok(isLoginPage(`<input name="password" type="password">`));
  assert.ok(!isLoginPage(poePage()));
});

/** Fake switch web UI: cookie login, PoE page, apply form. */
function fakeWeb(opts: { cookie?: boolean } = {}) {
  const useCookie = opts.cookie ?? true;
  let enabled = Array(16).fill(1) as number[];
  let session = "";
  let logins = 0;
  const posts: Record<string, string>[] = [];
  const http: HttpRequest = async ({ method, path, form, cookie }) => {
    if (method === "POST" && path.endsWith("cmd=1")) {
      logins++;
      if (form?.["password"] !== "pw") return { status: 200, body: `<input name="password">`, setCookie: [] };
      session = `hid=s${logins}`;
      return { status: 200, body: "ok", setCookie: useCookie ? [`${session};HttpOnly;Path=/;SameSite=Strict`] : [] };
    }
    const authed = useCookie ? cookie === session && session !== "" : session !== "";
    if (!authed) return { status: 200, body: LOGIN_REDIRECT, setCookie: [] };
    if (method === "GET" && path.endsWith("cmd=9216")) {
      const consumption = enabled.map((e, i) => (e && i === 13 ? 13000 : 0));
      return { status: 200, body: poePage({ poeEnabled: enabled, poeConsumption: consumption, poeDelivering: consumption.map((c) => (c ? 250 : 0)) }), setCookie: [] };
    }
    if (method === "POST" && form?.["cmd"] === "9217") {
      posts.push(form);
      enabled = enabled.map((_, i) => Number(form[`poe_en_${i}`]));
      return { status: 200, body: "applied", setCookie: [] };
    }
    return { status: 404, body: "", setCookie: [] };
  };
  return { http, posts, logins: () => logins, expire: () => void (session = "expired") };
}

test("WebSwitch reads watts, class and current, and logs in again when the session expires", async () => {
  const web = fakeWeb();
  const sw = new WebSwitch({ poePorts: 16, http: web.http, username: "admin", password: "pw", readLinks: async (ps) => new Map(ps.map((p) => [p, "up" as const])) });
  const all = await sw.readAll();
  const p14 = all.ports[13]!;
  assert.deepEqual([p14.delivering, p14.powerW, p14.pdClass, p14.currentMa, p14.link], [true, 13, 4, 250, "up"]);
  assert.equal(all.ports[0]!.pdClass, null);
  assert.equal(all.ports[0]!.status, "searching");
  assert.deepEqual(all.totals, { budgetW: 220, consumedW: 13 });
  assert.equal(web.logins(), 1);
  web.expire();
  assert.equal((await sw.readPort(14)).powerW, 13);
  assert.equal(web.logins(), 2);
});

test("firmware without a session cookie (IP sessions) also works", async () => {
  const web = fakeWeb({ cookie: false });
  const sw = new WebSwitch({ poePorts: 16, http: web.http, username: "admin", password: "pw" });
  assert.equal((await sw.readPort(14)).delivering, true);
  assert.equal(web.logins(), 1);
});

test("a wrong password fails with a clear error and does not leak the password", async () => {
  const web = fakeWeb();
  const sw = new WebSwitch({ poePorts: 16, http: web.http, username: "admin", password: "nope" });
  await assert.rejects(sw.readAll(), (err: Error) => /login failed/.test(err.message) && !err.message.includes("nope"));
});

test("cycle through the web form switches only the named port and ends powered", async () => {
  const web = fakeWeb();
  const sw = new WebSwitch({ poePorts: 16, http: web.http, username: "admin", password: "pw" });
  const svc = new PoeService({ driver: sw, portNames: { cam1: 14 }, poePorts: 16, sleep: async () => undefined });
  const state = await svc.cycle("cam1", 2000);
  assert.equal(state.delivering, true);
  assert.equal(state.powerW, 13);
  assert.equal(web.posts.length, 2);
  assert.equal(web.posts[0]!["poe_en_13"], "0");
  assert.equal(web.posts[1]!["poe_en_13"], "1");
  for (const post of web.posts) for (let i = 0; i < 16; i++) if (i !== 13) assert.equal(post[`poe_en_${i}`], "1");
});

test("with a setPoe writer (SNMP) the web form is never posted", async () => {
  const web = fakeWeb();
  const writes: [number, boolean][] = [];
  const sw = new WebSwitch({ poePorts: 16, http: web.http, username: "admin", password: "pw", setPoe: async (p, e) => void writes.push([p, e]) });
  await sw.setPoeEnabled(14, false);
  assert.deepEqual(writes, [[14, false]]);
  assert.equal(web.posts.length, 0);
  await assert.rejects(sw.setPoeEnabled(17, false), /No PoE port 17/);
});

test("driver choice: web when the login is set, snmp otherwise; PIPOE_DRIVER and PIPOE_WRITE_VIA win", () => {
  assert.equal(loadConfig({}).driver, "snmp");
  const web = loadConfig({ PIPOE_WEB_USER: "u", PIPOE_WEB_PASSWORD: "p" });
  assert.deepEqual([web.driver, web.writeVia, web.webScheme], ["web", "snmp", "http"]);
  assert.equal(loadConfig({ PIPOE_WEB_USER: "u", PIPOE_WEB_PASSWORD: "p", PIPOE_DRIVER: "snmp" }).driver, "snmp");
  assert.equal(loadConfig({ PIPOE_WRITE_VIA: "web" }).writeVia, "web");
});

/** Result table as the Cable Diagnostics page shows it (layout from the 2026-12-20 test on GE14). */
const CABLE_FAIL = `<table id="tblsort_183" class="tablesorter">
<thead><tr><th>Port</th><th>Channel A</th><th>Cable Length A</th><th>Channel B</th><th>Cable Length B</th><th>Channel C</th><th>Cable Length C</th><th>Channel D</th><th>Cable Length D</th><th>Result</th></tr></thead>
<tbody><tr><td>GE14</td><td>[Mismatch]</td><td>41.52 (m)</td><td>[Mismatch]</td><td>42.61 (m)</td><td>[Mismatch]</td><td>41.61 (m)</td><td>[Open]</td><td>41.67 (m)</td><td>FAIL</td></tr>
</tbody></table>`;

test("parseCableTest reads pair status, distance and the verdict", () => {
  const r = parseCableTest(CABLE_FAIL, 14)!;
  assert.equal(r.ok, false);
  assert.equal(r.result, "FAIL");
  assert.deepEqual(r.pairs[0], { pair: "A", status: "Mismatch", lengthM: 41.52 });
  assert.deepEqual(r.pairs[3], { pair: "D", status: "Open", lengthM: 41.67 });
  assert.equal(parseCableTest(CABLE_FAIL, 15), null);
  const okHtml = CABLE_FAIL.replace(/\[Mismatch\]|\[Open\]/g, "[OK]").replace("FAIL", "PASS");
  assert.equal(parseCableTest(okHtml, 14)!.ok, true);
});

test("cable test runs through the web UI on a named port and is refused on unnamed ports", async () => {
  const web = fakeWeb();
  const asked: string[] = [];
  const http: HttpRequest = async (req) => {
    if (req.path.includes("cmd=8705")) {
      asked.push(req.path);
      return { status: 200, body: CABLE_FAIL, setCookie: [] };
    }
    return web.http(req);
  };
  const sw = new WebSwitch({ poePorts: 16, http, username: "admin", password: "pw" });
  const svc = new PoeService({ driver: sw, portNames: { cam1: 14 }, poePorts: 16 });
  const r = await svc.cableTest("cam1");
  assert.equal(r.result, "FAIL");
  assert.deepEqual(asked, ["/cgi-bin/dispatcher.cgi?copper_port_selected=GE14&cmd=8705"]);
  await assert.rejects(svc.cableTest("9"), /refusing/);
});

test("cable test endpoint works in simulation and says 501 for drivers without it", async () => {
  const { buildApp } = await import("../src/app.js");
  const { app } = buildApp(loadConfig({ PIPOE_PORT_NAMES: "cam1=1" }));
  const res = await app.inject({ method: "POST", url: "/api/v1/poe/ports/cam1/cable-test" });
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().ok, true);
  await app.close();
  const { SimulatedSwitch } = await import("../src/sim-switch.js");
  const plain = new SimulatedSwitch(16, [1]);
  (plain as { cableTest?: unknown }).cableTest = undefined;
  const svc = new PoeService({ driver: plain, portNames: { cam1: 1 }, poePorts: 16 });
  await assert.rejects(svc.cableTest("cam1"), (err: { statusCode?: number }) => err.statusCode === 501);
});

/** Firmware 2.305: the test answers with a redirect, and the result row uses <th> cells. */
test("cable test follows the results redirect and reads <th> cells", async () => {
  const web = fakeWeb();
  const asked: string[] = [];
  const redirect = `<html><head></head><body><script type="text/javascript">window.location.replace("/cgi-bin/dispatcher.cgi?cmd=8704&copper_port_selected=GE15&copper_port_status=1");</script></body></html>`;
  const results = `<table id="tblsort_183" class="tablesorter"><thead><tr><th>Port</th><th>Channel A</th><th>Cable Length A</th></tr></thead>
    <tbody>
    <tr>
        <th>GE15</th>
        <th>[Linedriver]</th>
        <th>29.90 (m)</th>
        <th>[Linedriver]</th>
        <th>29.57 (m)</th>
        <th>[Linedriver]</th>
        <th>29.31 (m)</th>
        <th>[Linedriver]</th>
        <th>29.53 (m)</th>
        <th>FAIL</th>
    </tr>
    </tbody></table>`;
  const http: HttpRequest = async (req) => {
    if (req.path.includes("cmd=8705")) {
      asked.push(req.path);
      return { status: 200, body: redirect, setCookie: [] };
    }
    if (req.path.includes("cmd=8704")) {
      asked.push(req.path);
      return { status: 200, body: results, setCookie: [] };
    }
    return web.http(req);
  };
  const sw = new WebSwitch({ poePorts: 16, http, username: "admin", password: "pw" });
  const r = await sw.cableTest(15);
  assert.deepEqual(asked, ["/cgi-bin/dispatcher.cgi?copper_port_selected=GE15&cmd=8705", "/cgi-bin/dispatcher.cgi?cmd=8704&copper_port_selected=GE15&copper_port_status=1"]);
  assert.equal(r.result, "FAIL");
  assert.deepEqual(r.pairs.map((p) => [p.status, p.lengthM]), [["Linedriver", 29.9], ["Linedriver", 29.57], ["Linedriver", 29.31], ["Linedriver", 29.53]]);
  assert.equal(isLoginPage(redirect), false);
});
