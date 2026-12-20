import http from "node:http";
import https from "node:https";
import type { CableTestResult, LinkStatus, PoeStatus, PoeTotals, PortState, SwitchDriver } from "./types.js";

/**
 * Driver for the PLANET GS-4210 web UI (firmware 2.x). Reads the PoE Configuration page
 * (dispatcher.cgi?cmd=9216), whose script holds per-port arrays: enable state, class,
 * current in mA and consumption in mW. Firmware 2.305 needs the `hid` session cookie from the
 * login POST; 2.0 tracks the session by client IP. The password is only sent in the login body.
 *
 * Writes go either through SNMP (per-port admin enable, see SnmpSwitch) or through the web form
 * (cmd=9217), which posts the whole PoE table: every other port is sent back exactly as read.
 */

export interface HttpResponse {
  status: number;
  body: string;
  setCookie: string[];
}

/** One HTTP request; replaced by a fake in tests. */
export type HttpRequest = (req: { method: "GET" | "POST"; path: string; form?: Record<string, string> | undefined; cookie?: string | undefined }) => Promise<HttpResponse>;

export interface WebSwitchOptions {
  poePorts: number;
  http: HttpRequest;
  username: string;
  password: string;
  /** Per-port PoE on/off. Defaults to the web form. */
  setPoe?: ((port: number, enabled: boolean) => Promise<void>) | undefined;
  readLinks?: ((ports: number[]) => Promise<Map<number, LinkStatus>>) | undefined;
}

export interface PoePage {
  adminEnabled: boolean;
  /** 0 = allocation, 1 = consumption. */
  limitMode: number;
  budgetW: number | null;
  temperatureThreshold: string;
  enabled: number[]; // 0 disable, 1 enable, 2 schedule
  profile: number[];
  priority: number[]; // 0 critical, 1 high, 2 low
  allocation: number[]; // tenths of a watt
  force: number[] | null;
  extend: number[] | null;
  currentMa: number[];
  consumptionMw: number[];
  pdClass: number[]; // 8 or 9 = no class
}

const PRIORITY = ["critical", "high", "low"];

export type CablePair = CableTestResult["pairs"][number];

function cellText(html: string): string {
  return html.replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}

/** Parses the Test Results table of the Cable Diagnostics page (cmd=8704/8705). Null when it has no row for the port. */
export function parseCableTest(html: string, port: number): CableTestResult | null {
  const rows = [...html.matchAll(/<tr[^>]*>([\s\S]*?)(?=<tr|<\/tbody|<\/table)/gi)].map((m) =>
    [...m[1]!.matchAll(/<t[dh][^>]*>([\s\S]*?)(?=<t[dh]|<\/tr|$)/gi)].map((c) => cellText(c[1]!))
  );
  for (const cells of rows) {
    if (!cells.length || !new RegExp(`^(GE|gi)?${port}$`, "i").test(cells[0]!)) continue;
    const pairs: CablePair[] = [];
    for (let k = 0; k < 4; k++) {
      const status = cells[1 + k * 2];
      if (status === undefined) break;
      const len = cells[2 + k * 2];
      const n = len === undefined ? NaN : Number.parseFloat(len);
      pairs.push({ pair: "ABCD"[k] as CablePair["pair"], status: status.replace(/^\[|\]$/g, "").trim(), lengthM: Number.isFinite(n) ? n : null });
    }
    if (!pairs.length) continue;
    const result = cells[9]?.trim() || null;
    const pairsOk = pairs.every((p) => /^(ok|normal|pass)$/i.test(p.status));
    const verdictOk = result === null || /^(ok|pass|normal)$/i.test(result);
    return { port, ok: pairsOk && verdictOk, result, pairs };
  }
  return null;
}

function jsArray(html: string, name: string): number[] | null {
  const m = new RegExp(`var\\s+${name}\\s*=\\s*new Array\\(([^)]*)\\)`).exec(html);
  if (!m) return null;
  const list = m[1]!.split(",").map((s) => Number.parseInt(s.trim().replace(/^["']|["']$/g, ""), 10));
  return list.every((n) => Number.isFinite(n)) ? list : null;
}

function jsNumber(html: string, name: string): number | null {
  const m = new RegExp(`var\\s+${name}\\s*=\\s*["']?(-?\\d+)`).exec(html);
  return m ? Number.parseInt(m[1]!, 10) : null;
}

/** Parses the PoE Configuration page. Throws when the page is not that page or the arrays disagree. */
export function parsePoePage(html: string, ports: number): PoePage {
  const need = (name: string): number[] => {
    const a = jsArray(html, name);
    if (!a) throw new Error(`PoE page has no ${name} array (not logged in, or another firmware)`);
    if (a.length < ports) throw new Error(`PoE page ${name} has ${a.length} entries, expected ${ports}`);
    return a;
  };
  const admin = jsNumber(html, "poeAdmin");
  if (admin === null) throw new Error("PoE page has no poeAdmin (not logged in, or another firmware)");
  const opt = /name="opt"[^>]*value="(\d+)"/.exec(html)?.[1] ?? /value="(\d+)"[^>]*name="opt"/.exec(html)?.[1];
  const force = jsArray(html, "poeForce");
  const extend = jsArray(html, "poeExtend");
  return {
    adminEnabled: admin === 0,
    limitMode: jsNumber(html, "poeMode") ?? 1,
    budgetW: jsNumber(html, "powerBudget"),
    temperatureThreshold: opt ?? "120",
    enabled: need("poeEnabled"),
    profile: need("poeProfile"),
    priority: need("poePriority"),
    allocation: need("poeAllocation"),
    force: force && force.length >= ports ? force : null,
    extend: extend && extend.length >= ports ? extend : null,
    currentMa: need("poeDelivering"),
    consumptionMw: need("poeConsumption"),
    pdClass: need("poeClass")
  };
}

/** The form the web UI posts on Apply, with one port's PoE changed and everything else as read. */
export function buildPoeForm(page: PoePage, ports: number, port: number, enabled: boolean): Record<string, string> {
  const form: Record<string, string> = {
    enAdmin: page.adminEnabled ? "0" : "1",
    poeMode: String(page.limitMode),
    opt: page.temperatureThreshold
  };
  for (let i = 0; i < ports; i++) {
    form[`poe_en_${i}`] = String(i === port - 1 ? (enabled ? 1 : 0) : page.enabled[i]!);
    form[`poe_profile_${i}`] = String(page.profile[i]!);
    if (page.force) form[`poeForce_${i}`] = String(page.force[i]!);
    if (page.extend) form[`poeExtend_${i}`] = String(page.extend[i]!);
    form[`poe_priority_${i}`] = String(page.priority[i]!);
    form[`poe_allocation_${i}`] = String(page.allocation[i]! / 10);
  }
  form["cmd"] = "9217";
  return form;
}

function toState(page: PoePage, i: number, link: LinkStatus): Omit<PortState, "name"> {
  const en = page.enabled[i]!;
  const poeOn = en !== 0 && page.adminEnabled;
  const mw = page.consumptionMw[i]!;
  const delivering = poeOn && (mw > 0 || page.currentMa[i]! > 0);
  const status: PoeStatus = !poeOn ? "disabled" : delivering ? "delivering" : "searching";
  const cls = page.pdClass[i]!;
  return {
    port: i + 1,
    poeEnabled: en !== 0,
    status,
    delivering,
    link,
    powerW: poeOn ? Math.round(mw / 10) / 100 : 0,
    pdClass: delivering && cls >= 0 && cls <= 4 ? cls : null,
    currentMa: poeOn ? page.currentMa[i]! : 0,
    limitW: page.allocation[i]! / 10,
    priority: PRIORITY[page.priority[i]!] ?? String(page.priority[i]),
    mode: en === 2 ? "schedule" : en === 1 ? "enable" : "disable"
  };
}

export class WebSwitch implements SwitchDriver {
  private cookie: string | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: WebSwitchOptions) {}

  async readAll(): Promise<{ ports: Omit<PortState, "name">[]; totals: PoeTotals }> {
    const page = await this.readPage();
    const n = this.options.poePorts;
    const nums = Array.from({ length: n }, (_, i) => i + 1);
    const links = await this.links(nums);
    const ports = nums.map((p) => toState(page, p - 1, links.get(p) ?? "unknown"));
    const consumed = page.consumptionMw.slice(0, n).reduce((a, b) => a + b, 0);
    return { ports, totals: { budgetW: page.budgetW, consumedW: Math.round(consumed / 100) / 10 } };
  }

  async readPort(port: number): Promise<Omit<PortState, "name">> {
    const page = await this.readPage();
    const links = await this.links([port]);
    return toState(page, port - 1, links.get(port) ?? "unknown");
  }

  async setPoeEnabled(port: number, enabled: boolean): Promise<void> {
    if (!Number.isInteger(port) || port < 1 || port > this.options.poePorts) throw new Error(`No PoE port ${port}`);
    if (this.options.setPoe) return this.options.setPoe(port, enabled);
    await this.serial(async () => {
      const page = parsePoePage(await this.getPage("/cgi-bin/dispatcher.cgi?cmd=9216"), this.options.poePorts);
      const form = buildPoeForm(page, this.options.poePorts, port, enabled);
      const res = await this.request("POST", "/cgi-bin/dispatcher.cgi", form);
      if (res.status !== 200) throw new Error(`PoE apply returned HTTP ${res.status}`);
    });
  }

  /**
   * Runs the switch's copper (TDR) test on one port and returns the per-pair result.
   * The link on that port drops for a few seconds while the test runs.
   */
  async cableTest(port: number): Promise<CableTestResult> {
    if (!Number.isInteger(port) || port < 1 || port > this.options.poePorts) throw new Error(`No copper port ${port}`);
    return this.serial(async () => {
      const body = await this.getPage(`/cgi-bin/dispatcher.cgi?copper_port_selected=GE${port}&cmd=8705`);
      const direct = parseCableTest(body, port);
      if (direct) return direct;
      // Firmware 2.305 answers with a script redirect to the results page for that port.
      const target = resultRedirect(body) ?? `/cgi-bin/dispatcher.cgi?cmd=8704&copper_port_selected=GE${port}&copper_port_status=1`;
      const again = parseCableTest(await this.getPage(target), port);
      if (!again) throw new Error(`cable test on port ${port} returned no result row`);
      return again;
    });
  }

  async close(): Promise<void> {
    await this.queue.catch(() => undefined);
  }

  private readPage(): Promise<PoePage> {
    return this.serial(async () => parsePoePage(await this.getPage("/cgi-bin/dispatcher.cgi?cmd=9216"), this.options.poePorts));
  }

  /** GET a page, logging in first or again when the switch shows the login instead. */
  private async getPage(path: string): Promise<string> {
    if (this.cookie === undefined) await this.login();
    let res = await this.request("GET", path);
    if (isLoginPage(res.body)) {
      await this.login();
      res = await this.request("GET", path);
      if (isLoginPage(res.body)) throw new Error("switch web login failed (check PIPOE_WEB_USER / PIPOE_WEB_PASSWORD)");
    }
    if (res.status !== 200) throw new Error(`switch web UI returned HTTP ${res.status}`);
    return res.body;
  }

  private async login(): Promise<void> {
    this.cookie = undefined;
    const res = await this.options.http({
      method: "POST",
      path: "/cgi-bin/dispatcher.cgi?cmd=1",
      form: { username: this.options.username, password: this.options.password, login: "1" }
    });
    if (res.status !== 200) throw new Error(`switch web login returned HTTP ${res.status}`);
    const hid = res.setCookie.map((c) => /^\s*(hid=[^;]+)/.exec(c)?.[1]).find(Boolean);
    // Firmware 2.0 sets no cookie and tracks the session by IP: "" marks "logged in, no cookie".
    this.cookie = hid ?? "";
  }

  private request(method: "GET" | "POST", path: string, form?: Record<string, string>): Promise<HttpResponse> {
    return this.options.http({ method, path, form, cookie: this.cookie || undefined });
  }

  private async links(ports: number[]): Promise<Map<number, LinkStatus>> {
    if (!this.options.readLinks) return new Map();
    try {
      return await this.options.readLinks(ports);
    } catch {
      return new Map();
    }
  }

  /** One web request sequence at a time: the switch keeps one session per client. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.catch(() => undefined).then(fn);
    this.queue = next.catch(() => undefined);
    return next;
  }
}

/** The results page a cable-test answer redirects to, if it is one on this switch. */
export function resultRedirect(body: string): string | null {
  const m = /location\.replace\(["'](\/cgi-bin\/dispatcher\.cgi\?cmd=8704[^"']*)["']\)/.exec(body);
  return m ? m[1]! : null;
}

/** True when the switch answered with its login form or a redirect back to it. */
export function isLoginPage(body: string): boolean {
  return /name="password"/.test(body) || /dispatcher\.cgi\?cmd=(0|11)["']/.test(body) || /location\.replace\(['"]http:\/\/[\d.]+\/?['"]\)/.test(body);
}

/**
 * node:http based HttpRequest with a per-request timeout. The switch's Hydra web server sends
 * header lines that fetch (undici) rejects, so this uses the lenient parser.
 */
export function nodeHttp(host: string, timeoutMs: number, scheme: "http" | "https" = "http"): HttpRequest {
  return ({ method, path, form, cookie }) =>
    new Promise((resolve, reject) => {
      const headers: Record<string, string> = {};
      if (cookie) headers["cookie"] = cookie;
      const body = form ? new URLSearchParams(form).toString() : undefined;
      if (body !== undefined) {
        headers["content-type"] = "application/x-www-form-urlencoded";
        headers["content-length"] = String(Buffer.byteLength(body));
      }
      const lib = scheme === "https" ? https : http;
      const req = lib.request(
        { host, path, method, headers, insecureHTTPParser: true, timeout: timeoutMs, ...(scheme === "https" ? { rejectUnauthorized: false } : {}) },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            clearTimeout(timer);
            const sc = res.headers["set-cookie"];
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8"), setCookie: Array.isArray(sc) ? sc : sc ? [sc] : [] });
          });
          res.on("error", (err) => {
            clearTimeout(timer);
            reject(err);
          });
        }
      );
      // Whole-request deadline (the socket timeout only covers idle gaps).
      const timer = setTimeout(() => req.destroy(new Error(`switch web request timed out after ${timeoutMs} ms`)), timeoutMs);
      req.on("timeout", () => req.destroy(new Error(`switch web request timed out after ${timeoutMs} ms`)));
      req.on("error", (err) => {
        clearTimeout(timer);
        reject(err);
      });
      if (body !== undefined) req.write(body);
      req.end();
    });
}
