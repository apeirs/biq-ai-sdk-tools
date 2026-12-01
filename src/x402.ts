/**
 * Pinned x402 payer for the Blockchain IQ API: x402 v2, scheme "exact", USDC on Base only.
 *
 * One call:
 *   1. GET the resource unpaid. 200 = free. 402 = a price quote. Anything else is an error; nothing is signed.
 *   2. Check the quote against local pins: x402 v2, the exact resource URL we asked for, scheme "exact" on Base
 *      mainnet, Circle USDC, Blockchain IQ's payee, a price at or under the per-call cap, and today's spend plus
 *      this price at or under the daily cap (and the session budget, if one is set).
 *   3. Sign ONE EIP-3009 transferWithAuthorization for exactly that price (via @x402/evm) and send it once.
 *      There are no payment retries: a failed paid request is reported, never re-signed.
 *   4. 200 + PAYMENT-RESPONSE = paid. The settlement tx hash is returned and appended to the local ledger.
 *
 * The private key comes from BIQ_PRIVATE_KEY_FILE or BIQ_PRIVATE_KEY, is used only to sign locally, and is never
 * printed, logged or sent anywhere.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { x402Client } from "@x402/core/client";
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from "@x402/core/http";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { ExactEvmScheme } from "@x402/evm/exact/client";
import { createPublicClient, erc20Abi, http, type Address } from "viem";
import { privateKeyToAccount, type LocalAccount } from "viem/accounts";
import { base } from "viem/chains";

export const API = "https://www.blockchainiq.co/api/x402/v1";
export const NETWORK = "eip155:8453"; // Base mainnet
export const USDC_BASE: Address = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"; // Circle USDC on Base
export const PAY_TO: Address = "0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e"; // Blockchain IQ payee (catalog paymentRails)
export const HARD_MAX_ATOMIC = 1_000_000n; // no setting can raise one call above 1.00 USDC
const UA = "biq-ai-sdk-tools/1.0 (+https://github.com/apeirs/biq-ai-sdk-tools)";

/** A call failed. `charged` says whether a payment settled before the failure (the tx is in the message). */
export class BIQError extends Error {
  constructor(message: string, readonly charged = false, readonly status?: number) {
    super(message);
    this.name = "BIQError";
  }
}

export interface Receipt {
  utc: string;
  url: string;
  atomic: string;
  usd: string;
  tx: string | null;
  network: string;
  payer: string;
  explorer: string | null;
  error?: number;
}

export interface Paid<T = unknown> {
  data: T;
  receipt: Receipt | null; // null = the resource was free
}

export interface PayerOptions {
  maxUsdPerCall?: string; // default env BIQ_MAX_USD_PER_CALL or 0.05
  maxUsdPerDay?: string; // default env BIQ_MAX_USD_PER_DAY or 1.00
  budgetUsd?: string; // optional cap for this payer instance (one agent run), on top of the daily cap
  ledgerPath?: string; // default env BIQ_LEDGER or ~/.biq-x402/receipts.jsonl
  account?: LocalAccount; // default: loaded lazily from BIQ_PRIVATE_KEY_FILE / BIQ_PRIVATE_KEY on the first paid call
  fetch?: typeof globalThis.fetch;
  balanceOf?: (owner: Address) => Promise<bigint | null>; // default: Base RPC read, null if unreachable
  now?: () => Date;
  log?: (line: string) => void; // default: stderr
}

export function usd(atomic: bigint): string {
  const whole = atomic / 1_000_000n;
  const frac = (atomic % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `$${whole}.${frac.length < 2 ? frac.padEnd(2, "0") : frac}`;
}

export function toAtomic(text: string, name: string): bigint {
  if (!/^\d+(\.\d{1,6})?$/.test(text.trim())) throw new BIQError(`${name} must be a dollar amount like 0.05, got ${JSON.stringify(text)}`);
  const [w, f = ""] = text.trim().split(".");
  const atomic = BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, "0"));
  if (atomic <= 0n) throw new BIQError(`${name} must be above zero`);
  return atomic;
}

/** Builds the request URL. Parameters keep the given order; undefined values are dropped. */
export function buildUrl(path: string, params: Record<string, string | number | undefined> = {}): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.append(k, String(v));
  const s = q.toString();
  return API + path + (s ? `?${s}` : "");
}

/** True if two URLs name the same resource (query order and percent-encoding ignored). */
export function sameResource(a: string, b: string): boolean {
  let ua: URL, ub: URL;
  try {
    ua = new URL(a);
    ub = new URL(b);
  } catch {
    return false;
  }
  const strip = (p: string) => p.replace(/\/+$/, "");
  const sortedQuery = (u: URL) => JSON.stringify([...u.searchParams.entries()].sort());
  return ua.protocol === ub.protocol && ua.host.toLowerCase() === ub.host.toLowerCase()
    && strip(ua.pathname) === strip(ub.pathname) && sortedQuery(ua) === sortedQuery(ub);
}

/** Validates an unpaid 402 quote; returns the one Base USDC option it may pay. Throws BIQError otherwise. */
export function checkQuote(quote: unknown, url: string, maxAtomic: bigint): PaymentRequirements {
  const q = quote as PaymentRequired | null;
  if (!q || typeof q !== "object" || q.x402Version !== 2) throw new BIQError("refused: the 402 quote is not x402 version 2");
  if (!q.resource || !sameResource(String(q.resource.url ?? ""), url))
    throw new BIQError("refused: the 402 quote is for a different resource than the one requested");
  const onBase = (Array.isArray(q.accepts) ? q.accepts : []).filter((a) => a && a.network === NETWORK);
  if (onBase.length !== 1) throw new BIQError("refused: the quote has no single USDC-on-Base option");
  const a = onBase[0];
  if (a.scheme !== "exact") throw new BIQError(`refused: scheme ${JSON.stringify(a.scheme)} is not "exact"`);
  if (String(a.asset).toLowerCase() !== USDC_BASE.toLowerCase()) throw new BIQError(`refused: asset ${a.asset} is not Circle USDC on Base`);
  if (String(a.payTo).toLowerCase() !== PAY_TO.toLowerCase())
    throw new BIQError(`refused: payee ${a.payTo} is not Blockchain IQ's pinned payee ${PAY_TO}`);
  if (typeof a.amount !== "string" || !/^\d+$/.test(a.amount) || BigInt(a.amount) <= 0n)
    throw new BIQError("refused: the quoted amount is not a positive integer");
  if (BigInt(a.amount) > maxAtomic)
    throw new BIQError(`refused: price ${usd(BigInt(a.amount))} is above your cap of ${usd(maxAtomic)} per call (raise BIQ_MAX_USD_PER_CALL to allow it)`);
  const extra = (a.extra ?? {}) as Record<string, unknown>;
  if (extra.name !== "USD Coin" || extra.version !== "2")
    throw new BIQError("refused: the quote's EIP-712 domain is not USDC's (\"USD Coin\", version 2)");
  if ("assetTransferMethod" in extra && extra.assetTransferMethod !== "eip3009")
    throw new BIQError("refused: only EIP-3009 transferWithAuthorization is allowed (no Permit2 approvals)");
  const t = a.maxTimeoutSeconds;
  if (!Number.isInteger(t) || t < 1 || t > 600) throw new BIQError("refused: the quote's maxTimeoutSeconds is out of range");
  return a;
}

export function loadAccount(env: NodeJS.ProcessEnv = process.env): LocalAccount {
  let raw = "";
  if (env.BIQ_PRIVATE_KEY_FILE) {
    try {
      raw = readFileSync(env.BIQ_PRIVATE_KEY_FILE.replace(/^~(?=\/)/, homedir()), "utf8").trim();
    } catch (e) {
      throw new BIQError(`cannot read BIQ_PRIVATE_KEY_FILE (${(e as NodeJS.ErrnoException).code ?? "error"})`);
    }
  } else raw = (env.BIQ_PRIVATE_KEY ?? "").trim();
  if (!raw)
    throw new BIQError("no wallet: set BIQ_PRIVATE_KEY_FILE (a chmod 600 file holding a 0x private key) or BIQ_PRIVATE_KEY, "
      + "for a small wallet that holds USDC on Base. Or run with --quote to see prices without paying.");
  if (!raw.startsWith("0x")) raw = `0x${raw}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(raw)) throw new BIQError("the wallet key is not a 32-byte hex private key"); // never echo it
  return privateKeyToAccount(raw as `0x${string}`);
}

async function baseUsdcBalance(owner: Address): Promise<bigint | null> {
  try {
    const client = createPublicClient({ chain: base, transport: http(process.env.BIQ_RPC_BASE || undefined, { timeout: 15_000 }) });
    return await client.readContract({ address: USDC_BASE, abi: erc20Abi, functionName: "balanceOf", args: [owner] });
  } catch {
    return null;
  }
}

function errorText(body: string): string {
  try {
    const d = JSON.parse(body);
    return String(d.error ?? d.message ?? body).slice(0, 300);
  } catch {
    return body.slice(0, 300);
  }
}

function decodeOrNull<T>(fn: (h: string) => T, header: string | null): T | null {
  if (!header) return null;
  try {
    return fn(header);
  } catch {
    return null;
  }
}

export class BiqPayer {
  readonly perCall: bigint;
  readonly daily: bigint;
  readonly budget: bigint | null;
  readonly ledgerPath: string;
  spentThisSession = 0n;
  private account?: LocalAccount;
  private readonly fetch: typeof globalThis.fetch;
  private readonly balanceOf: (owner: Address) => Promise<bigint | null>;
  private readonly now: () => Date;
  private readonly log: (line: string) => void;
  private queue: Promise<unknown> = Promise.resolve(); // paid calls run one at a time so the caps hold

  constructor(opts: PayerOptions = {}, env: NodeJS.ProcessEnv = process.env) {
    const perCall = toAtomic(opts.maxUsdPerCall ?? env.BIQ_MAX_USD_PER_CALL ?? "0.05", "BIQ_MAX_USD_PER_CALL");
    this.perCall = perCall > HARD_MAX_ATOMIC ? HARD_MAX_ATOMIC : perCall;
    this.daily = toAtomic(opts.maxUsdPerDay ?? env.BIQ_MAX_USD_PER_DAY ?? "1.00", "BIQ_MAX_USD_PER_DAY");
    this.budget = opts.budgetUsd ? toAtomic(opts.budgetUsd, "budgetUsd") : null;
    this.ledgerPath = opts.ledgerPath ?? env.BIQ_LEDGER ?? join(homedir(), ".biq-x402", "receipts.jsonl");
    this.account = opts.account;
    this.fetch = opts.fetch ?? globalThis.fetch;
    this.balanceOf = opts.balanceOf ?? baseUsdcBalance;
    this.now = opts.now ?? (() => new Date());
    this.log = opts.log ?? ((line) => process.stderr.write(line + "\n"));
  }

  /** USDC spent today (UTC) according to the local ledger. */
  spentToday(): bigint {
    const today = this.now().toISOString().slice(0, 10);
    let total = 0n;
    let text = "";
    try {
      text = readFileSync(this.ledgerPath, "utf8");
    } catch {
      return 0n;
    }
    for (const line of text.split("\n")) {
      try {
        const r = JSON.parse(line);
        if (typeof r.utc === "string" && r.utc.startsWith(today) && /^\d+$/.test(String(r.atomic))) total += BigInt(r.atomic);
      } catch {
        /* skip partial lines */
      }
    }
    return total;
  }

  private record(receipt: Receipt) {
    mkdirSync(dirname(this.ledgerPath), { recursive: true });
    appendFileSync(this.ledgerPath, JSON.stringify(receipt) + "\n");
  }

  private async request(url: string, headers: Record<string, string> = {}) {
    try {
      const r = await this.fetch(url, { headers: { "User-Agent": UA, Accept: "application/json", ...headers } });
      return { status: r.status, headers: r.headers, body: await r.text() };
    } catch (e) {
      throw new BIQError(`network error reaching ${new URL(url).host}: ${(e as Error).message} (not charged)`);
    }
  }

  /** Reads the price of a resource from its free 402 quote. Never signs. */
  async quote(path: string, params?: Record<string, string | number | undefined>) {
    const url = buildUrl(path, params);
    const r = await this.request(url);
    if (r.status === 200) return { url, atomic: 0n, usd: "free" };
    const { accept } = this.parseQuote(r, url, path);
    return { url, atomic: BigInt(accept.amount), usd: usd(BigInt(accept.amount)) };
  }

  private parseQuote(r: { status: number; headers: Headers; body: string }, url: string, path: string) {
    if (r.status !== 402) {
      const hint = r.status === 503 ? " (data not fresh enough to sell)" : "";
      throw new BIQError(`HTTP ${r.status} from ${path}: ${errorText(r.body)}${hint} (not charged)`, false, r.status);
    }
    let quote: unknown = decodeOrNull(decodePaymentRequiredHeader, r.headers.get("payment-required"));
    if (!quote) {
      try {
        quote = JSON.parse(r.body);
      } catch {
        quote = null;
      }
    }
    return { quote: quote as PaymentRequired, accept: checkQuote(quote, url, this.perCall) };
  }

  /** GET one Blockchain IQ resource, paying for it if it is paid. */
  get<T = unknown>(path: string, params?: Record<string, string | number | undefined>): Promise<Paid<T>> {
    const run = this.queue.then(() => this.getNow<T>(path, params));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async getNow<T>(path: string, params?: Record<string, string | number | undefined>): Promise<Paid<T>> {
    const url = buildUrl(path, params);
    const first = await this.request(url);
    if (first.status === 200) return { data: JSON.parse(first.body) as T, receipt: null };
    const { quote, accept } = this.parseQuote(first, url, path);
    const amount = BigInt(accept.amount);

    const today = this.spentToday();
    if (today + amount > this.daily)
      throw new BIQError(`refused: ${usd(today)} already spent today; ${usd(amount)} more would pass your daily cap of ${usd(this.daily)} (BIQ_MAX_USD_PER_DAY)`);
    if (this.budget !== null && this.spentThisSession + amount > this.budget)
      throw new BIQError(`refused: this run has spent ${usd(this.spentThisSession)} of its ${usd(this.budget)} budget; ${path} costs ${usd(amount)}`);

    this.account ??= loadAccount();
    const account = this.account;
    const bal = await this.balanceOf(account.address);
    if (bal !== null && bal < amount)
      throw new BIQError(`wallet ${account.address} holds ${usd(bal)} USDC on Base; this call costs ${usd(amount)}. Fund it with USDC on Base (no ETH needed: the payment is gasless)`);

    // One signature for exactly the validated option; the library only ever sees that option.
    const client = new x402Client(() => accept).register(NETWORK, new ExactEvmScheme(account));
    const payload = await client.createPaymentPayload({ ...quote, accepts: [accept] });
    const auth = (payload.payload as { authorization?: Record<string, string> }).authorization;
    if (!auth || String(auth.to).toLowerCase() !== PAY_TO.toLowerCase() || auth.value !== accept.amount
      || String(auth.from).toLowerCase() !== account.address.toLowerCase())
      throw new BIQError("refused: the signed authorization does not match the validated quote (not sent, not charged)");

    const paid = await this.request(url, { "PAYMENT-SIGNATURE": encodePaymentSignatureHeader(payload) });
    const settled = decodeOrNull(decodePaymentResponseHeader, paid.headers.get("payment-response") ?? paid.headers.get("x-payment-response"));
    const tx = settled?.success && settled.transaction ? settled.transaction : null;
    const receipt: Receipt = {
      utc: this.now().toISOString().replace(/\.\d{3}Z$/, "Z"), url, atomic: amount.toString(), usd: usd(amount), tx,
      network: settled?.network ?? NETWORK, payer: settled?.payer ?? account.address,
      explorer: tx ? `https://basescan.org/tx/${tx}` : null,
    };
    if (paid.status !== 200) {
      if (tx) {
        this.record({ ...receipt, error: paid.status });
        this.spentThisSession += amount;
      }
      const detail = decodeOrNull(decodePaymentRequiredHeader, paid.headers.get("payment-required"))?.error ?? errorText(paid.body);
      throw new BIQError(`HTTP ${paid.status} after payment: ${detail} (${tx ? `charged, tx ${tx}` : "not charged"}; not retried)`, !!tx, paid.status);
    }
    this.record(receipt);
    this.spentThisSession += amount;
    this.log(`[x402] paid ${receipt.usd} USDC on Base for ${path}${tx ? ` | tx ${tx} | ${receipt.explorer}` : " | no tx hash returned"}`);
    let data: T;
    try {
      data = JSON.parse(paid.body) as T;
    } catch {
      throw new BIQError(`paid response from ${path} is not JSON (charged${tx ? `, tx ${tx}` : ""})`, true, 200);
    }
    return { data, receipt };
  }
}
