import { readFileSync, writeFileSync } from "node:fs";
import { decodePaymentSignatureHeader } from "@x402/core/http";
import { verifyTypedData } from "viem";
import { describe, expect, it, vi } from "vitest";
import { BIQError, buildUrl, checkQuote, HARD_MAX_ATOMIC, PAY_TO, sameResource, toAtomic, USDC_BASE, usd } from "../src/x402.js";
import { json, mockFetch, payer, quoteFor, quoteResponse, seller, settled, testAccount, TX } from "./helpers.js";

const URL_SNAP = buildUrl("/stablecoins");
const body = { data: [{ ok: true }] };

describe("paid call", () => {
  it("signs one EIP-3009 authorization for exactly the quote and records the receipt", async () => {
    const { fetch, calls } = seller({ "/stablecoins": body });
    const p = payer(fetch);
    const r = await p.get("/stablecoins");

    expect(r.data).toEqual(body);
    expect(r.receipt).toMatchObject({ tx: TX, usd: "$0.02", atomic: "20000", url: URL_SNAP, explorer: `https://basescan.org/tx/${TX}` });
    expect(calls).toHaveLength(2);
    expect(calls[0].headers["PAYMENT-SIGNATURE"]).toBeUndefined();

    const payload = decodePaymentSignatureHeader(calls[1].headers["PAYMENT-SIGNATURE"]);
    expect(payload.x402Version).toBe(2);
    expect(payload.accepted.network).toBe("eip155:8453");
    const auth = (payload.payload as any).authorization;
    expect(auth).toMatchObject({ from: testAccount().address, to: PAY_TO, value: "20000" });
    const valid = await verifyTypedData({
      address: testAccount().address,
      domain: { name: "USD Coin", version: "2", chainId: 8453, verifyingContract: USDC_BASE },
      types: {
        TransferWithAuthorization: [
          { name: "from", type: "address" }, { name: "to", type: "address" }, { name: "value", type: "uint256" },
          { name: "validAfter", type: "uint256" }, { name: "validBefore", type: "uint256" }, { name: "nonce", type: "bytes32" }],
      },
      primaryType: "TransferWithAuthorization",
      message: { ...auth, value: BigInt(auth.value), validAfter: BigInt(auth.validAfter), validBefore: BigInt(auth.validBefore) },
      signature: (payload.payload as any).signature,
    });
    expect(valid).toBe(true);

    const ledger = readFileSync(p.ledgerPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]).toMatchObject({ tx: TX, atomic: "20000", utc: "2026-12-01T15:00:00Z" });
    expect(p.spentThisSession).toBe(20000n);
  });

  it("returns a free resource as is, without signing", async () => {
    const { fetch, calls } = mockFetch(() => json({ free: true }));
    const r = await payer(fetch).get("/sample");
    expect(r).toEqual({ data: { free: true }, receipt: null });
    expect(calls).toHaveLength(1);
  });

  it("quote() reads the price and never signs", async () => {
    const { fetch, calls } = seller({ "/stablecoins": body });
    expect(await payer(fetch).quote("/stablecoins")).toMatchObject({ usd: "$0.02", atomic: 20000n });
    expect(calls).toHaveLength(1);
  });
});

describe("quote pins (nothing is signed when one fails)", () => {
  const cases: [string, (q: any) => void, RegExp][] = [
    ["x402 v1", (q) => (q.x402Version = 1), /not x402 version 2/],
    ["another resource", (q) => (q.resource.url = buildUrl("/brief")), /different resource/],
    ["another payee", (q) => (q.accepts[0].payTo = "0x000000000000000000000000000000000000dEaD"), /pinned payee/],
    ["another asset", (q) => (q.accepts[0].asset = "0x4200000000000000000000000000000000000006"), /not Circle USDC/],
    ["no Base option", (q) => (q.accepts = q.accepts.filter((a: any) => a.network !== "eip155:8453")), /no single USDC-on-Base/],
    ["two Base options", (q) => q.accepts.push({ ...q.accepts[0] }), /no single USDC-on-Base/],
    ["price above the cap", (q) => (q.accepts[0].amount = "50001"), /above your cap of \$0.05/],
    ["non-integer amount", (q) => (q.accepts[0].amount = "0.02"), /positive integer/],
    ["scheme upto", (q) => (q.accepts[0].scheme = "upto"), /not "exact"/],
    ["foreign EIP-712 domain", (q) => (q.accepts[0].extra = { name: "USDC", version: "2" }), /EIP-712 domain/],
    ["Permit2 transfer", (q) => (q.accepts[0].extra.assetTransferMethod = "permit2"), /EIP-3009/],
    ["timeout out of range", (q) => (q.accepts[0].maxTimeoutSeconds = 86400), /maxTimeoutSeconds/],
  ];
  for (const [name, alter, msg] of cases) {
    it(`refuses ${name}`, async () => {
      const { fetch, calls } = mockFetch((url) => quoteResponse(quoteFor(url, alter)));
      await expect(payer(fetch).get("/stablecoins")).rejects.toThrow(msg);
      expect(calls).toHaveLength(1);
    });
  }

  it("accepts the real Blockchain IQ quote", () => {
    expect(checkQuote(quoteFor(URL_SNAP), URL_SNAP, 50_000n).amount).toBe("20000");
  });
});

describe("spend caps", () => {
  it("refuses when today's ledger plus the price passes the daily cap", async () => {
    const { fetch, calls } = seller({ "/stablecoins": body });
    const p = payer(fetch, { maxUsdPerDay: "0.10" });
    writeFileSync(p.ledgerPath, JSON.stringify({ utc: "2026-12-01T01:00:00Z", atomic: "90000" }) + "\n"
      + JSON.stringify({ utc: "2026-11-30T23:00:00Z", atomic: "900000" }) + "\n");
    expect(p.spentToday()).toBe(90000n);
    await expect(p.get("/stablecoins")).rejects.toThrow(/daily cap of \$0.10/);
    expect(calls).toHaveLength(1);
  });

  it("refuses past the run budget", async () => {
    const { fetch, calls } = seller({ "/stablecoins": body });
    const p = payer(fetch, { budgetUsd: "0.03" });
    await p.get("/stablecoins");
    await expect(p.get("/stablecoins")).rejects.toThrow(/\$0.02 of its \$0.03 budget/);
    expect(calls).toHaveLength(3);
  });

  it("serializes concurrent calls so the caps hold", async () => {
    const { fetch } = seller({ "/stablecoins": body });
    const p = payer(fetch, { maxUsdPerDay: "0.03" });
    const results = await Promise.allSettled([p.get("/stablecoins"), p.get("/stablecoins")]);
    expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
  });

  it("clamps the per-call cap to the hard maximum", () => {
    expect(payer(mockFetch(() => json({})).fetch, { maxUsdPerCall: "5" }).perCall).toBe(HARD_MAX_ATOMIC);
  });

  it("refuses when the wallet cannot cover the price", async () => {
    const { fetch, calls } = seller({ "/stablecoins": body });
    await expect(payer(fetch, { balanceOf: async () => 10_000n }).get("/stablecoins")).rejects.toThrow(/holds \$0.01 USDC/);
    expect(calls).toHaveLength(1);
  });
});

describe("errors", () => {
  it("explains a missing wallet without signing", async () => {
    vi.stubEnv("BIQ_PRIVATE_KEY", "");
    vi.stubEnv("BIQ_PRIVATE_KEY_FILE", "");
    const { fetch } = seller({ "/stablecoins": body });
    await expect(payer(fetch, { account: undefined }).get("/stablecoins")).rejects.toThrow(/no wallet/);
    vi.unstubAllEnvs();
  });

  it("never echoes a malformed key", async () => {
    vi.stubEnv("BIQ_PRIVATE_KEY", "0xnot-a-key-secret123");
    const { fetch } = seller({ "/stablecoins": body });
    const err = await payer(fetch, { account: undefined }).get("/stablecoins").catch((e) => e);
    expect(err.message).toMatch(/not a 32-byte hex private key/);
    expect(err.message).not.toContain("secret123");
    vi.unstubAllEnvs();
  });

  it("reports a rejected payment as not charged and does not retry", async () => {
    const { fetch, calls } = mockFetch((url) => quoteResponse(quoteFor(url, (q) => (q.error = "invalid signature"))));
    const err = await payer(fetch).get("/stablecoins").catch((e) => e);
    expect(err).toBeInstanceOf(BIQError);
    expect(err.charged).toBe(false);
    expect(err.message).toMatch(/HTTP 402 after payment: invalid signature \(not charged; not retried\)/);
    expect(calls).toHaveLength(2);
  });

  it("reports a settled payment with a failed response as charged and logs it", async () => {
    const { fetch, calls } = mockFetch((url, paid) =>
      paid ? json({ error: "upstream down" }, 500, settled(testAccount().address)) : quoteResponse(quoteFor(url)));
    const p = payer(fetch);
    const err = await p.get("/stablecoins").catch((e) => e);
    expect(err.charged).toBe(true);
    expect(err.message).toContain(`charged, tx ${TX}`);
    expect(JSON.parse(readFileSync(p.ledgerPath, "utf8"))).toMatchObject({ tx: TX, error: 500 });
    expect(calls).toHaveLength(2);
  });

  it("passes the server's reason on a 400 and does not sign", async () => {
    const { fetch, calls } = mockFetch(() => json({ error: "chain must be one of ethereum, base, arbitrum" }, 400));
    await expect(payer(fetch).get("/stablecoins/events", { chain: "solana" })).rejects.toThrow(/HTTP 400 .*chain must be one of.*not charged/);
    expect(calls).toHaveLength(1);
  });

  it("explains a 503 stale-data answer", async () => {
    const { fetch } = mockFetch(() => json({ error: "stale" }, 503));
    await expect(payer(fetch).get("/stablecoins")).rejects.toThrow(/not fresh enough to sell\) \(not charged\)/);
  });

  it("wraps network failures", async () => {
    const fetch = (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof globalThis.fetch;
    await expect(payer(fetch).get("/stablecoins")).rejects.toThrow(/network error reaching www.blockchainiq.co: fetch failed \(not charged\)/);
  });
});

describe("helpers", () => {
  it("compares resource URLs ignoring query order and encoding", () => {
    expect(sameResource(`${URL_SNAP}?a=1&b=x%3Ay`, `${URL_SNAP.replace("www.", "WWW.")}?b=x:y&a=1`)).toBe(true);
    expect(sameResource(`${URL_SNAP}?a=1`, `${URL_SNAP}?a=2`)).toBe(false);
    expect(sameResource(URL_SNAP, URL_SNAP.replace("https", "http"))).toBe(false);
    expect(sameResource("not a url", URL_SNAP)).toBe(false);
  });

  it("formats and parses dollar amounts", () => {
    expect([usd(20000n), usd(10000n), usd(1500n), usd(1_000_000n)]).toEqual(["$0.02", "$0.01", "$0.0015", "$1.00"]);
    expect(toAtomic("0.05", "x")).toBe(50000n);
    expect(() => toAtomic("-1", "x")).toThrow(/dollar amount/);
    expect(() => toAtomic("0", "x")).toThrow(/above zero/);
  });
});
