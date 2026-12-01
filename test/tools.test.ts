import { generateText, stepCountIs } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { describe, expect, it } from "vitest";
import { normalizeAddresses } from "../src/guard.js";
import { createBiqTools } from "../src/tools.js";
import { fixture, NOW, payer, seller, TX } from "./helpers.js";

const FROZEN = normalizeAddresses([fixture("events-base-usdc-blacklist.json").data.events[0].subject])[0];
const CLEAN = "0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e";
const bodies = {
  "/stablecoins": fixture("stablecoins.json"),
  "/stablecoins/events": fixture("events-base-usdc-blacklist.json"),
  "/stablecoins/history": { data: { chain: "base", token: "USDC", days: [] } },
};
const live = async (_c: string, _t: string, addrs: string[]) => Object.fromEntries(addrs.map((a) => [a, a === FROZEN]));
const opts = { toolCallId: "t1", messages: [], context: {} };

function setup() {
  const { fetch, calls } = seller(bodies);
  const { tools, payer: p } = createBiqTools({ payer: payer(fetch), guardDeps: { readBlacklisted: live, now: () => NOW } });
  return { tools, calls, p };
}

describe("AI SDK tools", () => {
  it("exposes four tools with zod input schemas", () => {
    const { tools } = setup();
    expect(Object.keys(tools).sort()).toEqual(["counterpartyGuard", "stablecoinControlEvents", "stablecoinHistory", "stablecoinSnapshot"]);
    for (const t of Object.values(tools)) expect(t.description).toMatch(/Costs \$0\.0[24]/);
  });

  it("counterpartyGuard.execute pays two calls and returns a HOLD for a frozen address", async () => {
    const { tools, calls, p } = setup();
    const out: any = await tools.counterpartyGuard.execute!({ chain: "base", token: "USDC", addresses: [CLEAN, FROZEN], lookbackDays: 90 }, opts);
    expect(out.verdict).toBe("HOLD");
    expect(out.payments).toEqual([
      { usd: "$0.02", tx: TX, explorer: `https://basescan.org/tx/${TX}` },
      { usd: "$0.02", tx: TX, explorer: `https://basescan.org/tx/${TX}` },
    ]);
    const paidUrls = calls.filter((c) => c.headers["PAYMENT-SIGNATURE"]).map((c) => c.url);
    expect(paidUrls).toEqual([
      "https://www.blockchainiq.co/api/x402/v1/stablecoins",
      "https://www.blockchainiq.co/api/x402/v1/stablecoins/events?chain=base&token=USDC&type=blacklist&since=2026-09-02",
    ]);
    expect(p.spentThisSession).toBe(40000n);
  });

  it("rejects a bad address before paying anything", async () => {
    const { tools, calls } = setup();
    await expect(tools.counterpartyGuard.execute!({ chain: "base", token: "USDC", addresses: ["0xnope"], lookbackDays: 90 }, opts))
      .rejects.toThrow(/not an EVM address/);
    expect(calls).toHaveLength(0);
  });

  it("stablecoinSnapshot filters rows and reports the payment", async () => {
    const { tools } = setup();
    const out: any = await tools.stablecoinSnapshot.execute!({ chain: "arbitrum" }, opts);
    expect(out.data.map((r: any) => `${r.chain}/${r.token}`)).toEqual(["arbitrum/USDC"]);
    expect(out.payment.tx).toBe(TX);
  });

  it("stablecoinHistory and stablecoinControlEvents pass their parameters through", async () => {
    const { tools, calls } = setup();
    await tools.stablecoinHistory.execute!({ chain: "ethereum", token: "EURC", days: 7 }, opts);
    await tools.stablecoinControlEvents.execute!({ type: "upgrade", since: "2026-10-01" }, opts);
    const paid = calls.filter((c) => c.headers["PAYMENT-SIGNATURE"]).map((c) => c.url.replace(/^.*\/v1/, ""));
    expect(paid).toEqual(["/stablecoins/history?chain=ethereum&token=EURC&days=7", "/stablecoins/events?type=upgrade&since=2026-10-01"]);
  });

  it("runs inside an AI SDK tool loop (mock model, no API key)", async () => {
    const { tools, p } = setup();
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };
    const model = new MockLanguageModelV4({
      doGenerate: [
        {
          content: [{ type: "tool-call", toolCallId: "c1", toolName: "counterpartyGuard", input: JSON.stringify({ chain: "base", addresses: [FROZEN] }) }],
          finishReason: { unified: "tool-calls", raw: "tool_use" }, usage, warnings: [],
        },
        { content: [{ type: "text", text: "HOLD: the counterparty is frozen." }], finishReason: { unified: "stop", raw: "end_turn" }, usage, warnings: [] },
      ] as any,
    });
    const result = await generateText({ model, tools, prompt: "Can I accept USDC on Base from this address?", stopWhen: stepCountIs(4) });
    const toolResult: any = result.steps[0].toolResults[0];
    expect(toolResult.toolName).toBe("counterpartyGuard");
    expect(toolResult.output.verdict).toBe("HOLD");
    expect(toolResult.input).toMatchObject({ token: "USDC", lookbackDays: 90 }); // zod defaults applied
    expect(result.text).toBe("HOLD: the counterparty is frozen.");
    expect(p.spentThisSession).toBe(40000n);
  });
});
