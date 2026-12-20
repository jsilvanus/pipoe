export type PoeStatus = "delivering" | "searching" | "disabled" | "fault" | "other";
export type LinkStatus = "up" | "down" | "unknown";

export interface PortState {
  port: number;
  name?: string | undefined;
  /** PoE administratively enabled on the port. */
  poeEnabled: boolean;
  status: PoeStatus;
  /** True when the switch reports that it is delivering power. */
  delivering: boolean;
  link: LinkStatus;
  /** Power drawn by the device, if the switch reports it. */
  powerW: number | null;
  /** Fields the telnet CLI driver adds; absent with SNMP. */
  pdClass?: number | null | undefined;
  currentMa?: number | null | undefined;
  /** Per-port power limit in watts. */
  limitW?: number | null | undefined;
  priority?: string | undefined;
  /** PoE mode as the switch names it (e.g. End-Span), or "schedule". */
  mode?: string | undefined;
}

export interface PoeTotals {
  /** Watts the switch can deliver in total, if reported. */
  budgetW: number | null;
  /** Watts currently consumed by all ports, if reported. */
  consumedW: number | null;
}

export interface SwitchSnapshot {
  ports: PortState[];
  totals: PoeTotals;
}

/** Low-level access to one switch. Ports are numbered like the front panel (1..n). */
export interface SwitchDriver {
  readAll(): Promise<{ ports: Omit<PortState, "name">[]; totals: PoeTotals }>;
  /** Reads one port only. Used to verify a write without loading the whole switch. */
  readPort?(port: number): Promise<Omit<PortState, "name">>;
  setPoeEnabled(port: number, enabled: boolean): Promise<void>;
  /** Copper (TDR) cable test on one port, if the driver can run it. */
  cableTest?(port: number): Promise<CableTestResult>;
  close(): Promise<void>;
}

export interface CableTestResult {
  port: number;
  ok: boolean;
  result: string | null;
  pairs: { pair: "A" | "B" | "C" | "D"; status: string; lengthM: number | null }[];
}

export class PoeError extends Error {
  constructor(
    readonly statusCode: number,
    message: string
  ) {
    super(message);
  }
}
