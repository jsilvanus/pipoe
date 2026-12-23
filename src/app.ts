import { readFileSync } from "node:fs";
import Fastify, { type FastifyInstance } from "fastify";
import type { AppConfig } from "./config.js";
import { decide, PUBLIC_ROUTES } from "./access.js";
import { PoeService } from "./poe-service.js";
import { SimulatedSwitch } from "./sim-switch.js";
import { netSnmpAccess, OID, SnmpSwitch } from "./snmp-switch.js";
import { nodeHttp, WebSwitch } from "./web-switch.js";
import type { LinkStatus } from "./types.js";
import { PoeError, type SwitchDriver } from "./types.js";

export function buildDriver(config: AppConfig): SwitchDriver {
  if (config.mode === "simulation") {
    const connected = Object.values(config.portNames);
    return new SimulatedSwitch(config.poePorts, connected.length ? connected : [1, 2]);
  }
  const snmpOptions = {
    pseGroup: config.pseGroup,
    poePorts: config.poePorts,
    portPowerOid: config.portPowerOid,
    portPowerScale: config.portPowerScale
  };
  if (config.driver === "web") {
    if (!config.webUser || !config.webPassword) throw new Error("PIPOE_DRIVER=web needs PIPOE_WEB_USER and PIPOE_WEB_PASSWORD");
    const snmpRead = netSnmpAccess(config.switchHost, config.snmpPort, config.snmpCommunity, config.snmpTimeoutMs);
    const snmp = new SnmpSwitch(
      snmpRead,
      netSnmpAccess(config.switchHost, config.snmpPort, config.snmpWriteCommunity, config.snmpTimeoutMs),
      snmpOptions
    );
    return new WebSwitch({
      poePorts: config.poePorts,
      http: nodeHttp(config.switchHost, Math.max(3000, Math.min(config.snmpTimeoutMs, 10000)), config.webScheme),
      username: config.webUser,
      password: config.webPassword,
      setPoe: config.writeVia === "snmp" ? (port, enabled) => snmp.setPoeEnabled(port, enabled) : undefined,
      readLinks: async (ports) => {
        const values = await snmpRead.get(ports.map((p) => `${OID.ifOperStatus}.${p}`));
        const links = new Map<number, LinkStatus>();
        for (const v of values) {
          const port = Number.parseInt(v.oid.split(".").pop() ?? "", 10);
          links.set(port, v.value === 1 ? "up" : v.value === 2 ? "down" : "unknown");
        }
        return links;
      }
    });
  }
  return new SnmpSwitch(
    netSnmpAccess(config.switchHost, config.snmpPort, config.snmpCommunity, config.snmpTimeoutMs),
    netSnmpAccess(config.switchHost, config.snmpPort, config.snmpWriteCommunity, config.snmpTimeoutMs),
    snmpOptions
  );
}

export function buildApp(config: AppConfig, driver: SwitchDriver = buildDriver(config)): { app: FastifyInstance; service: PoeService } {
  const app = Fastify({ logger: { level: process.env["NODE_ENV"] === "test" ? "silent" : "info" } });
  const service = new PoeService({
    driver,
    portNames: config.portNames,
    poePorts: config.poePorts,
    allowUnlisted: config.allowUnlisted,
    stepTimeoutMs: config.stepTimeoutMs
  });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof PoeError) return reply.status(err.statusCode).send({ error: err.message });
    const status = (err as { statusCode?: number }).statusCode ?? 500;
    return reply.status(status).send({ error: status >= 500 ? "Internal error" : (err as Error).message });
  });

  // Access levels (docs/access-levels in piecosystem). `off` serves everything as before.
  const access = config.access;
  if (access.mode !== "off") {
    app.addHook("onRequest", async (req, reply) => {
      const pattern = req.routeOptions?.url ?? req.url.split("?")[0] ?? "";
      if (PUBLIC_ROUTES.has(`${req.method} ${pattern}`)) return;
      const decision = decide(req.method, pattern, req.headers.authorization, access.keys);
      if (decision.allowed) return;
      if (access.mode === "log") {
        req.log.warn({ event: "access_would_refuse", route: `${req.method} ${pattern}`, required: decision.required, presented: decision.presented ?? null });
        return;
      }
      return reply.status(decision.status).send({ error: decision.status === 401 ? "Unauthorized" : "Forbidden" });
    });
  }

  // Legacy PIPOE_API_KEY for /api calls. In `on` mode the level keys decide instead.
  app.addHook("onRequest", async (req, reply) => {
    if (!config.apiKey || access.mode === "on" || !req.url.startsWith("/api")) return;
    if (req.headers.authorization !== `Bearer ${config.apiKey}`) return reply.status(401).send({ error: "Unauthorized" });
  });

  app.get("/health", async () => ({ ok: true, mode: config.mode, driver: config.mode === "production" ? config.driver : "simulation", writeVia: config.mode === "production" && config.driver === "web" ? config.writeVia : undefined }));
  app.get("/openapi.json", async (_req, reply) => {
    const file = new URL("../openapi/openapi.json", import.meta.url);
    return reply.type("application/json").send(readFileSync(file, "utf8"));
  });

  app.get("/api/v1/poe", async () => service.list());
  app.get<{ Params: { port: string } }>("/api/v1/poe/ports/:port", async (req) => service.get(req.params.port));
  app.post<{ Params: { port: string }; Body: { enabled?: unknown } }>("/api/v1/poe/ports/:port/power", async (req) => {
    if (typeof req.body?.enabled !== "boolean") throw new PoeError(400, "Body must be {\"enabled\": true|false}");
    return service.setPower(req.params.port, req.body.enabled);
  });
  app.post<{ Params: { port: string }; Body: { offMs?: unknown } | undefined }>("/api/v1/poe/ports/:port/cycle", async (req) => {
    const offMs = req.body?.offMs;
    if (offMs !== undefined && (typeof offMs !== "number" || !Number.isFinite(offMs))) throw new PoeError(400, "offMs must be a number");
    return service.cycle(req.params.port, offMs as number | undefined);
  });

  app.post<{ Params: { port: string } }>("/api/v1/poe/ports/:port/cable-test", async (req) => service.cableTest(req.params.port));

  app.addHook("onClose", async () => service.close());
  return { app, service };
}
