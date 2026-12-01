/** Blockchain IQ x402 resources as Vercel AI SDK tools. Every paid call goes through one pinned BiqPayer. */
import { tool } from "ai";
import { z } from "zod";
import {
  assess, normalizeAddresses, readBlacklisted, type EventsPage, type GuardReport, type SnapshotRow, type StableChain, type StableToken,
} from "./guard.js";
import { BiqPayer, type Paid, type PayerOptions, type Receipt } from "./x402.js";

const chain = z.enum(["ethereum", "base", "arbitrum"]);
const token = z.enum(["USDC", "EURC"]);
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "YYYY-MM-DD");

/** Input of counterpartyGuard (also used by the CLI to validate arguments before anything is paid). */
export const guardInputSchema = z.object({
  chain,
  token: token.default("USDC"),
  addresses: z.array(z.string()).min(1).max(25).describe("EVM addresses of the counterparties"),
  lookbackDays: z.number().int().min(1).max(90).default(90).describe("days of blacklist history to fetch"),
});

interface Envelope<T> {
  data: T;
}

const payment = (r: Receipt | null) => (r ? { usd: r.usd, tx: r.tx, explorer: r.explorer } : { usd: "free", tx: null, explorer: null });

export interface GuardInput {
  chain: StableChain;
  token: StableToken;
  addresses: string[];
  lookbackDays?: number;
}

export interface GuardDeps {
  readBlacklisted?: typeof readBlacklisted;
  now?: () => Date;
}

/** Two paid calls (/stablecoins $0.02 + /stablecoins/events $0.02) plus free live contract reads. */
export async function runGuard(payer: BiqPayer, input: GuardInput, deps: GuardDeps = {}): Promise<{ report: GuardReport; payments: Receipt[] }> {
  const addresses = normalizeAddresses(input.addresses);
  if (!addresses.length) throw new Error("give at least one address to check");
  if (input.chain === "arbitrum" && input.token === "EURC") throw new Error("EURC is not tracked on arbitrum (ethereum and base only)");
  const now = (deps.now ?? (() => new Date()))();
  const lookback = Math.min(Math.max(input.lookbackDays ?? 90, 1), 90);
  const since = new Date(now.getTime() - lookback * 86_400_000).toISOString().slice(0, 10);

  // Validate the address list before spending anything; then the live reads run alongside the paid calls.
  const live = (deps.readBlacklisted ?? readBlacklisted)(input.chain, input.token, addresses);
  const snap = await payer.get<Envelope<SnapshotRow[]>>("/stablecoins");
  const row = snap.data.data.find((r) => r.chain === input.chain && r.token === input.token);
  if (!row) throw new Error(`the snapshot has no ${input.token} row for ${input.chain}`);
  const ev = await payer.get<Envelope<EventsPage>>("/stablecoins/events", { chain: input.chain, token: input.token, type: "blacklist", since });
  const report = assess({
    chain: input.chain, token: input.token, addresses, snapshot: row, events: ev.data.data, blacklistedNow: await live, now,
  });
  return { report, payments: [snap.receipt, ev.receipt].filter((r): r is Receipt => r !== null) };
}

export interface BiqToolsOptions extends PayerOptions {
  payer?: BiqPayer;
  guardDeps?: GuardDeps;
}

/**
 * Returns AI SDK tools backed by the Blockchain IQ x402 API. Pass `budgetUsd` to cap what one agent run may spend;
 * the per-call cap (default $0.05) and the daily ledger cap (default $1.00) always apply.
 */
export function createBiqTools(options: BiqToolsOptions = {}) {
  const payer = options.payer ?? new BiqPayer(options);
  const get = async <T>(path: string, params?: Record<string, string | number | undefined>) => {
    const r: Paid<Envelope<T>> = await payer.get<Envelope<T>>(path, params);
    return { data: r.data.data, payment: payment(r.receipt) };
  };

  return {
    payer,
    tools: {
      counterpartyGuard: tool({
        description: "Before sending or accepting Circle USDC/EURC: checks whether counterparty addresses are blacklisted (frozen) by "
          + "Circle and whether the token contract is paused, freshly upgraded or has data gaps. Returns PROCEED, CAUTION or HOLD with "
          + "reasons and dated blacklist history. Costs $0.04 (two paid Blockchain IQ calls).",
        inputSchema: guardInputSchema,
        execute: async (input) => {
          const { report, payments } = await runGuard(payer, input, options.guardDeps);
          return { ...report, payments: payments.map(payment) };
        },
      }),
      stablecoinSnapshot: tool({
        description: "Circle USDC (Ethereum, Base, Arbitrum) and EURC (Ethereum, Base) right now: total supply, 1/7/30-day supply change, "
          + "net issuance by minter class (CCTP, Gateway, other), paused flag, implementation and last upgrade, control-role holders, "
          + "blacklist size and 30-day changes. Costs $0.02.",
        inputSchema: z.object({ chain: chain.optional(), token: token.optional() }),
        execute: async ({ chain: c, token: t }) => {
          const r = await get<SnapshotRow[]>("/stablecoins");
          return { ...r, data: r.data.filter((row) => (!c || row.chain === c) && (!t || row.token === t)) };
        },
      }),
      stablecoinControlEvents: tool({
        description: "Circle USDC/EURC control events since a date (at most 90 days back), newest first, 500 a page: blacklistings and "
          + "reversals, pauses, minter changes, role changes, upgrades, each with time, tx and subject address. Costs $0.02 per page.",
        inputSchema: z.object({
          since: day.optional().describe("first UTC day, default 30 days ago, at most 90 days ago"),
          chain: chain.optional(),
          token: token.optional(),
          type: z.enum(["blacklist", "pause", "minter", "role", "upgrade"]).optional(),
          cursor: z.string().optional().describe("nextCursor from the previous page"),
        }),
        execute: async (p) => get<EventsPage>("/stablecoins/events", p),
      }),
      stablecoinHistory: tool({
        description: "Daily history for one Circle token on one chain (1-365 days): end-of-day supply, mints, burns, net issuance by minter "
          + "class, control events and blacklist changes. Costs $0.02.",
        inputSchema: z.object({ chain: chain.default("base"), token: token.default("USDC"), days: z.number().int().min(1).max(365).default(30) }),
        execute: async (p) => get<unknown>("/stablecoins/history", p),
      }),
    },
  };
}
