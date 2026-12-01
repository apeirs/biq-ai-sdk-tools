/**
 * Counterparty guard: before an agent sends or accepts Circle USDC/EURC, check that
 *   - the token contract on that chain is not paused, not freshly upgraded, and its data is complete and fresh
 *     (Blockchain IQ /stablecoins snapshot, read from the contracts by Blockchain IQ), and
 *   - no counterparty address was blacklisted (frozen) by Circle: the dated Blacklisted/UnBlacklisted history from
 *     Blockchain IQ /stablecoins/events, cross-checked with a free live isBlacklisted() read on the token contract
 *     (which also covers blacklistings older than the 90-day event window).
 * The verdict is PROCEED, CAUTION or HOLD, with the reasons.
 */
import { createPublicClient, getAddress, http, isAddress, parseAbi, type Address, type Chain } from "viem";
import { arbitrum, base, mainnet } from "viem/chains";

export type StableChain = "ethereum" | "base" | "arbitrum";
export type StableToken = "USDC" | "EURC";
export type Verdict = "PROCEED" | "CAUTION" | "HOLD";

/** Circle's token contracts (pinned; the snapshot's `contract` must match). */
export const CONTRACTS: Record<StableChain, Partial<Record<StableToken, Address>>> = {
  ethereum: { USDC: "0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", EURC: "0x1aBaEA1f7C830bD89Acc67eC4af516284b1bC33c" },
  base: { USDC: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", EURC: "0x60a3E35Cc302bFA44Cb288Bc5a4F316Fdb1adb42" },
  arbitrum: { USDC: "0xaf88d065e77c8cC2239327C5EDb3A432268e5831" },
};

export interface SnapshotRow {
  chain: string;
  token: string;
  contract: string;
  asOfDay: string;
  totalSupply: number;
  supplyChange: { d1: number; d7: number; d30: number };
  paused: boolean;
  implementation: string;
  lastUpgradeAt: string | null;
  blacklist: { current: number; complete: boolean; adds30d: number; removes30d: number };
  lastControlEvent?: { type: string; time: string; tx: string; subject: string } | null;
  openGaps: number;
}

export interface ControlEvent {
  chain: string;
  token: string;
  type: string;
  event: string; // Blacklisted | UnBlacklisted | ...
  time: string;
  day: string;
  tx: string;
  subject: string | null;
}

export interface EventsPage {
  since: string;
  until: string;
  events: ControlEvent[];
  nextCursor: string | null;
  gaps: { chain: string; token: string; day: string; reason: string }[];
}

export type AddressStatus = "CLEAR" | "FROZEN" | "WAS_FROZEN";

export interface AddressFinding {
  address: Address;
  status: AddressStatus;
  blacklistedNow: boolean | null; // live contract read; null = RPC unavailable
  history: { event: string; time: string; tx: string }[];
  note: string;
}

export interface GuardReport {
  verdict: Verdict;
  chain: StableChain;
  token: StableToken;
  contract: string;
  dataAsOf: string;
  window: { since: string; until: string };
  reasons: string[]; // why the verdict is not PROCEED (empty for PROCEED)
  context: string[]; // informational lines
  addresses: AddressFinding[];
}

export const RECENT_UPGRADE_DAYS = 30;
export const SUPPLY_DROP_PCT = -10; // 7-day supply fall that counts as a run signal

export function normalizeAddresses(list: string[]): Address[] {
  const out: Address[] = [];
  for (const a of list) {
    if (!isAddress(a, { strict: false })) throw new Error(`not an EVM address: ${JSON.stringify(a)}`);
    const c = getAddress(a);
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

const daysBetween = (a: Date, b: Date) => (a.getTime() - b.getTime()) / 86_400_000;
const fmtUsd = (n: number) => {
  const a = Math.abs(n);
  return `${n < 0 ? "-" : ""}$${a >= 1e9 ? `${(a / 1e9).toFixed(2)}B` : `${(a / 1e6).toFixed(1)}M`}`;
};

/** Pure: turns the two Blockchain IQ responses and the live reads into a verdict. */
export function assess(args: {
  chain: StableChain;
  token: StableToken;
  addresses: Address[];
  snapshot: SnapshotRow;
  events: EventsPage;
  blacklistedNow: Record<string, boolean | null>;
  now: Date;
}): GuardReport {
  const { chain, token, snapshot: s, events, now } = args;
  const hold: string[] = [];
  const caution: string[] = [];
  const context: string[] = [];

  const pinned = CONTRACTS[chain][token];
  if (!pinned || s.contract.toLowerCase() !== pinned.toLowerCase())
    hold.push(`data names contract ${s.contract} for ${token} on ${chain}, not Circle's ${pinned ?? "(none)"}`);
  if (s.paused) hold.push(`${token} on ${chain} is PAUSED: transfers revert`);
  if (s.lastUpgradeAt && daysBetween(now, new Date(s.lastUpgradeAt)) <= RECENT_UPGRADE_DAYS)
    caution.push(`contract implementation upgraded ${s.lastUpgradeAt.slice(0, 10)} (within ${RECENT_UPGRADE_DAYS} days) to ${s.implementation}`);
  if (daysBetween(now, new Date(`${s.asOfDay}T23:59:59Z`)) > 2) caution.push(`snapshot is stale: newest complete day is ${s.asOfDay}`);
  if (s.openGaps > 0) caution.push(`snapshot has ${s.openGaps} open data gap(s)`);
  if (events.gaps.length) caution.push(`event history has ${events.gaps.length} incomplete day(s): ${events.gaps.map((g) => g.day).join(", ")}`);
  if (events.nextCursor) caution.push("more than one page of blacklist events in the window; only the newest page was checked");
  const pct7 = s.totalSupply ? (s.supplyChange.d7 / (s.totalSupply - s.supplyChange.d7)) * 100 : 0;
  if (pct7 <= SUPPLY_DROP_PCT) caution.push(`supply fell ${pct7.toFixed(1)}% in 7 days (redemption run signal)`);

  context.push(`supply ${fmtUsd(s.totalSupply)}; 7d ${s.supplyChange.d7 >= 0 ? "+" : ""}${fmtUsd(s.supplyChange.d7)} (${pct7.toFixed(2)}%), 30d ${fmtUsd(s.supplyChange.d30)}`);
  context.push(`Circle blacklist: ${s.blacklist.current} addresses, +${s.blacklist.adds30d}/-${s.blacklist.removes30d} in 30 days; `
    + `${events.events.filter((e) => e.event === "Blacklisted").length} blacklistings since ${events.since}`);
  if (s.lastControlEvent) context.push(`last control event: ${s.lastControlEvent.type} at ${s.lastControlEvent.time}`);

  const addresses = args.addresses.map((address): AddressFinding => {
    const history = events.events
      .filter((e) => e.subject && e.subject.toLowerCase() === address.toLowerCase())
      .sort((a, b) => a.time.localeCompare(b.time))
      .map((e) => ({ event: e.event, time: e.time, tx: e.tx }));
    const live = args.blacklistedNow[address] ?? null;
    const lastEvent = history.at(-1)?.event;
    let status: AddressStatus;
    let note: string;
    if (live === true) {
      status = "FROZEN";
      note = history.length ? `blacklisted by Circle (${history.filter((h) => h.event === "Blacklisted").at(-1)?.time ?? "see history"}), still blacklisted on chain`
        : `blacklisted on chain (before ${events.since}, outside the event window)`;
    } else if (live === false) {
      status = history.length ? "WAS_FROZEN" : "CLEAR";
      note = history.length ? "was blacklisted in the window and later removed; not blacklisted now" : "not blacklisted on chain; no blacklist events in the window";
    } else {
      // live read unavailable: fall back to the dated history alone
      status = lastEvent === "Blacklisted" ? "FROZEN" : history.length ? "WAS_FROZEN" : "CLEAR";
      note = `live isBlacklisted() read unavailable; judged from events since ${events.since} only`;
      if (status === "CLEAR") caution.push(`${address}: not verified on chain (RPC unavailable); events since ${events.since} show nothing`);
    }
    if (status === "FROZEN") hold.push(`${address} is blacklisted by Circle: ${token} sent to or from it is frozen`);
    if (status === "WAS_FROZEN") caution.push(`${address} was blacklisted by Circle in the window and later removed`);
    return { address, status, blacklistedNow: live, history, note };
  });

  return {
    verdict: hold.length ? "HOLD" : caution.length ? "CAUTION" : "PROCEED",
    chain, token, contract: s.contract, dataAsOf: s.asOfDay,
    window: { since: events.since, until: events.until },
    reasons: [...hold, ...caution], context, addresses,
  };
}

const CHAINS: Record<StableChain, Chain> = { ethereum: mainnet, base, arbitrum };
const blacklistAbi = parseAbi(["function isBlacklisted(address) view returns (bool)"]);

/** Free live reads of FiatToken.isBlacklisted(address); null per address when the RPC is unreachable. */
export async function readBlacklisted(chain: StableChain, token: StableToken, addresses: Address[]): Promise<Record<string, boolean | null>> {
  const contract = CONTRACTS[chain][token];
  const out: Record<string, boolean | null> = {};
  if (!contract) return Object.fromEntries(addresses.map((a) => [a, null]));
  const rpc = process.env[`BIQ_RPC_${chain.toUpperCase()}`] || undefined;
  const client = createPublicClient({ chain: CHAINS[chain], transport: http(rpc, { timeout: 15_000 }) });
  await Promise.all(addresses.map(async (a) => {
    try {
      out[a] = await client.readContract({ address: contract, abi: blacklistAbi, functionName: "isBlacklisted", args: [a] });
    } catch {
      out[a] = null;
    }
  }));
  return out;
}

export function formatReport(r: GuardReport): string {
  const lines = [
    `${r.verdict}  ${r.token} on ${r.chain} (${r.contract}), data as of ${r.dataAsOf}, blacklist events ${r.window.since}..${r.window.until}`,
  ];
  if (r.reasons.length) lines.push("why:", ...r.reasons.map((x) => `  - ${x}`));
  lines.push("addresses:");
  for (const a of r.addresses) {
    lines.push(`  ${a.status.padEnd(10)} ${a.address}  ${a.note}`);
    for (const h of a.history) lines.push(`             ${h.time} ${h.event} tx ${h.tx}`);
  }
  lines.push("context:", ...r.context.map((x) => `  ${x}`));
  return lines.join("\n");
}
