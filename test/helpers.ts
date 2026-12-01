import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encodePaymentRequiredHeader, encodePaymentResponseHeader } from "@x402/core/http";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BiqPayer, type PayerOptions } from "../src/x402.js";

export const fixture = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8"));
export const TX = `0x${"ab".repeat(32)}`;
export const NOW = new Date("2026-12-01T15:00:00Z");

/** A real Blockchain IQ 402 quote (from /stablecoins), re-pointed at `url` and optionally altered. */
export function quoteFor(url: string, alter: (q: any) => void = () => {}) {
  const q = structuredClone(fixture("quote-stablecoins.json"));
  q.resource.url = url;
  alter(q);
  return q;
}

export interface Call {
  url: string;
  headers: Record<string, string>;
}

type Route = (url: string, paid: boolean) => Response | Promise<Response>;

/** A fetch stand-in: records every request; `route` decides each response. No network. */
export function mockFetch(route: Route) {
  const calls: Call[] = [];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    calls.push({ url, headers });
    return route(url, "PAYMENT-SIGNATURE" in headers);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

export const quoteResponse = (q: unknown) =>
  json({ error: "Payment required" }, 402, { "PAYMENT-REQUIRED": encodePaymentRequiredHeader(q as any) });

export const settled = (payer: string, tx = TX) =>
  ({ "PAYMENT-RESPONSE": encodePaymentResponseHeader({ success: true, transaction: tx, network: "eip155:8453", payer } as any) });

/** A standard BIQ seller: unpaid = 402 quote for the exact URL, paid = 200 body + settlement header. */
export function seller(bodies: Record<string, unknown>, account = testAccount()) {
  return mockFetch((url, paid) => {
    const path = new URL(url).pathname.replace("/api/x402/v1", "");
    if (!(path in bodies)) return json({ error: "not found" }, 404);
    return paid ? json(bodies[path], 200, settled(account.address)) : quoteResponse(quoteFor(url));
  });
}

let cached: ReturnType<typeof privateKeyToAccount> | undefined;
/** A throwaway key generated at test time; nothing is ever signed for a real chain transfer. */
export const testAccount = () => (cached ??= privateKeyToAccount(generatePrivateKey()));

export function payer(fetch: typeof globalThis.fetch, opts: PayerOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "biq-test-"));
  return new BiqPayer({
    account: testAccount(), fetch, balanceOf: async () => 1_000_000n, now: () => NOW, log: () => {},
    ledgerPath: join(dir, "receipts.jsonl"), ...opts,
  }, {});
}
