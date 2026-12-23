# pipoe

Small service and CLI that talks to the PoE switch of the Raspberry Pi production ecosystem and switches power to named devices: read which ports are active and what they draw, turn PoE on or off per port, or cycle a port. First target: the **PLANET GS-4210-16P2S** (16 gigabit PoE ports + 2 SFP, hardware V2) in the church rack, at 192.168.1.2. Set `PIPOE_SWITCH_HOST` when the address changes.

Scope is deliberately small: on-demand reads and switches only. No polling, no watchdog and no automatic cycling. Callers (for example picam's camera freeze handling, see `jsilvanus/picam` `docs/camera-diagnostics-proposal.md`) decide when to cycle.

> **Status 2026-12-20:** the switch is at 192.168.1.2 on firmware 2.305b251017. The web driver reads real per-port watts, class and current from it. Switching a port (SNMP or web form) and the cable test have not yet been run against the real switch.

## What it does

- `GET /api/v1/poe`: all PoE ports (PoE on/off, status `delivering|searching|disabled|fault|other`, link up/down, power in W if known) and switch totals (budget, consumed).
- `GET /api/v1/poe/ports/{port}`: one port, by number or configured name.
- `POST /api/v1/poe/ports/{port}/power` `{ "enabled": true|false }`: switch PoE; the state is read back and a mismatch is an error.
- `POST /api/v1/poe/ports/{port}/cycle` `{ "offMs": 5000 }`: off, wait (1 to 60 s), on. If a cycle fails halfway it tries to switch the port back on.
- `POST /api/v1/poe/ports/{port}/cable-test`: the switch's copper (TDR) test on a named port, per pair status (OK, Open, Short, Mismatch) and distance in metres, plus the switch's PASS/FAIL verdict. Web driver only. The port's link drops for a few seconds while it runs, so don't run it on a camera that is on air.
- `GET /openapi.json`, `GET /health`.

Safety: only ports with a name in `PIPOE_PORT_NAMES` can be switched (reads work for every port, `PIPOE_ALLOW_UNLISTED=1` lifts this), one switch or cycle at a time per port (409 otherwise), optional bearer token `PIPOE_API_KEY` on `/api`. The service holds the SNMP write community, so keep it off the open network.

## Run

```bash
pnpm install
pnpm run build
PIPOE_MODE=production pnpm start    # default mode is simulation (a fake 16-port switch)
pnpm exec pipoe list                     # CLI, PIPOE_URL defaults to http://127.0.0.1:3108
pnpm exec pipoe cycle cam1
```

Configuration is in `.env.example`. Defaults to port 3108.

The service and the CLI read a `.env` file from the working directory at startup (or the file named by `PIPOE_ENV_FILE`, which must exist). Variables already set in the environment win over the file, so a systemd `EnvironmentFile=` still overrides it. Keep the file out of git (it is in `.gitignore`) and `chmod 600` it: it holds the SNMP communities.

## Switch setup (SNMP)

On the PLANET switch enable SNMP (v2c) and set a read community; a write community is needed for on/off/cycle. Put them in `PIPOE_SNMP_COMMUNITY` / `PIPOE_SNMP_WRITE_COMMUNITY`. Never commit them.

The driver reads, per `PIPOE_PSE_GROUP` (default 1) and port:

| Value | OID |
|---|---|
| PoE admin enable (read/write; 1 on, 2 off) | `1.3.6.1.2.1.105.1.1.1.3.<group>.<port>` |
| PoE detection status (3 = delivering) | `1.3.6.1.2.1.105.1.1.1.6.<group>.<port>` |
| Link (ifOperStatus) | `1.3.6.1.2.1.2.2.1.8.<port>` (assumes ifIndex = port number) |
| PoE budget / consumed, watts | `1.3.6.1.2.1.105.1.3.1.1.2.<group>` / `.4.<group>` |

Per-port watts are not in the standard MIB, and I could not find PLANET's MIB for the GS-4210 series online. Get the MIB files from PLANET's support site, or walk the enterprise subtree `1.3.6.1.4.1.10456` on the switch. If the switch's own MIB has them, set `PIPOE_SNMP_PORT_POWER_OID` (prefix, the port number is appended) and `PIPOE_SNMP_PORT_POWER_SCALE` (multiplier to watts). Otherwise `powerW` is `null`.

### Probe results so far (2026-11-01)

SNMP is disabled on the switch; enabling it waits for Wednesday. The switch web UI (login form `POST /cgi-bin/dispatcher.cgi?cmd=1`) does show per-port PoE watts (at that moment ports 4, 7, 14 and 15 drew 4.0, 2.6, 13.4 and 0.4 W), so the hardware reports it. SNMP turned out not to expose per-port power, so the web driver below reads it from the web UI.

### Probe results 2026-12-20 (GS-4210-16P2S at 192.168.1.2)

SNMP answers, but this firmware's PoE data is unusable:

- The enterprise subtree `1.3.6.1.4.1.10456` returns noSuchObject: no PLANET private MIB, so no per-port watts over SNMP.
- Detection status flips between 2 (searching) and 4 (fault) on ports with running cameras, class always reads 0, consumption always reads 0 W.
- Walking `1.3.6.1.2.1.105.1.1.1` stalls the agent, and the next request after the stall gets no answer. pipoe therefore verifies a write by reading only the switched port, and every switch call inside a request has a deadline (`PIPOE_STEP_TIMEOUT_MS`, default 12000). A call past it returns 504; a cycle that fails still tries to power the port back on.
- Firmware 2.0b190304 had telnet (23) and HTTP (80). After the update to 2.305b251017 (2026-12-20) telnet is closed and HTTPS (443) is open. The update made SNMP detection status and class correct, but there are still no per-port watts over SNMP.

## Web driver (default when the switch login is set)

With `PIPOE_WEB_USER` and `PIPOE_WEB_PASSWORD` set, pipoe reads the switch web UI's PoE Configuration page (`/cgi-bin/dispatcher.cgi?cmd=9216`) for per-port enable state, watts, current, PD class, priority and power limit, and SNMP `ifOperStatus` for link. Firmware 2.305 keeps the web session in an `hid` cookie; 2.0 tracks it by client IP. Both work. The login goes only into the login POST body, never into logs or errors.

| Variable | Default | Meaning |
|---|---|---|
| `PIPOE_DRIVER` | `web` if the login is set, else `snmp` | Backend for production mode |
| `PIPOE_WEB_USER` / `PIPOE_WEB_PASSWORD` | (none) | Switch admin login. Keep it in the env file only |
| `PIPOE_WRITE_VIA` | `snmp` | How the web driver switches a port: `snmp` sets `pethPsePortAdminEnable` for that port only; `web` posts the web UI's PoE form, which sends the whole table back with only that port changed |
| `PIPOE_WEB_SCHEME` | `http` | `https` for the switch's self-signed HTTPS |
| `PIPOE_STEP_TIMEOUT_MS` | `12000` | Deadline per switch call inside a request |

The switch's web server sends headers that Node's `fetch` rejects, so the driver uses `node:http` with the lenient parser.

### Read-only probes to confirm on the real switch

Run from the Pi (needs `snmp` tools); these only read:

```bash
SW=192.168.0.100; C=public
snmpwalk -v2c -c $C $SW 1.3.6.1.2.1.105.1.1.1.3   # admin enable per port
snmpwalk -v2c -c $C $SW 1.3.6.1.2.1.105.1.1.1.6   # detection status per port
snmpwalk -v2c -c $C $SW 1.3.6.1.2.1.105.1.3.1.1   # budget and consumption
snmpwalk -v2c -c $C $SW 1.3.6.1.2.1.2.2.1.2       # ifDescr: ifIndex to port name
snmpwalk -v2c -c $C $SW 1.3.6.1.2.1.2.2.1.8       # link state
snmpwalk -v2c -c $C $SW 1.3.6.1.4.1.10456         # PLANET enterprise subtree (find per-port power)
```

## Development

`pnpm test` runs the unit tests (simulated switch, fake SNMP session, HTTP via `inject`). `pnpm run build` type-checks and compiles.

## Pi ecosystem

This repository is part of the Pi production ecosystem. Per the other Pi repos' rule, changes to its role, API, ports or status belong in `piecosystem` (`docs/projects-catalog.md`, `docs/inter-service-matrix.md`).

## Access levels

Shared contract: piecosystem `docs/access-levels.md`. Five levels: view, content-creation, operate, setup, admin.

- `PIPOE_KEY_<LEVEL>` holds one key per level. Callers such as picam send a key of the level they need: PoE power, power-cycle and cable-test are setup.
- `PIPOE_ACCESS_ENFORCE`: `off` (default, unchanged), `log`, `on`. In `on` mode the legacy `PIPOE_API_KEY` no longer grants access.
- `/health` and `/openapi.json` stay open.
