/**
 * guard: run the counterpartyGuard tool directly (no LLM, no API key).
 *   npm run guard -- --chain base [--token USDC] [--days 90] [--json] [--quote] ADDRESS [ADDRESS...]
 * agent: let a model use all four tools (needs AI_GATEWAY_API_KEY; BIQ_MODEL picks the model).
 *   npm run agent -- "Is it safe to accept USDC on Base from 0x...?"
 * Exit codes (guard): 0 PROCEED, 10 CAUTION, 11 HOLD; errors: 2 not charged, 1 charged before the failure.
 */
import { stepCountIs, ToolLoopAgent } from "ai";
import { formatReport, type GuardReport } from "./guard.js";
import { createBiqTools, guardInputSchema } from "./tools.js";
import { BIQError, BiqPayer, usd } from "./x402.js";

const EXIT = { PROCEED: 0, CAUTION: 10, HOLD: 11 } as const;
const USAGE = `usage:
  npm run guard -- --chain base|ethereum|arbitrum [--token USDC|EURC] [--days 1-90] [--json] [--quote] ADDRESS...
  npm run agent -- "question"   (needs AI_GATEWAY_API_KEY)`;

function parseArgs(argv: string[]) {
  const opts: Record<string, string | boolean> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--json" || a === "--quote" || a === "--help" || a === "-h") opts[a.replace(/^-+/, "")] = true;
    else if (a.startsWith("--")) {
      const v = argv[++i];
      if (v === undefined) throw new BIQError(`${a} needs a value\n${USAGE}`);
      opts[a.slice(2)] = v;
    } else rest.push(a);
  }
  return { opts, rest };
}

async function guard(argv: string[]) {
  const { opts, rest } = parseArgs(argv);
  if (opts.help || opts.h) return void console.log(USAGE);
  const { tools, payer } = createBiqTools();
  if (opts.quote) {
    for (const p of ["/stablecoins", "/stablecoins/events"] as const) {
      const q = await payer.quote(p);
      console.log(`${p} costs ${q.usd} (quote read for free; nothing signed)`);
    }
    return;
  }
  const input = guardInputSchema.safeParse({
    chain: opts.chain, token: opts.token ?? "USDC", addresses: rest, lookbackDays: opts.days ? Number(opts.days) : undefined,
  });
  if (!input.success) throw new BIQError(`${input.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}\n${USAGE}`);
  // The same execute() an LLM would call, invoked directly.
  const out = (await tools.counterpartyGuard.execute!(input.data, { toolCallId: "cli", messages: [], context: {} })) as GuardReport & {
    payments: { usd: string; tx: string | null; explorer: string | null }[];
  };
  if (opts.json) console.log(JSON.stringify(out, null, 2));
  else {
    console.log(formatReport(out));
    console.log("paid:", out.payments.map((p) => `${p.usd} tx ${p.tx}`).join(", ") || "nothing");
  }
  process.exitCode = EXIT[out.verdict];
}

async function agent(argv: string[]) {
  const prompt = argv.join(" ").trim();
  if (!prompt) throw new BIQError(USAGE);
  if (!process.env.AI_GATEWAY_API_KEY && !process.env.VERCEL_OIDC_TOKEN)
    throw new BIQError("agent mode needs AI_GATEWAY_API_KEY (Vercel AI Gateway). Without one, use: npm run guard -- ...");
  const payer = new BiqPayer({ budgetUsd: process.env.BIQ_AGENT_BUDGET_USD ?? "0.10" });
  const { tools } = createBiqTools({ payer });
  const model = process.env.BIQ_MODEL ?? "anthropic/claude-haiku-4.5";
  const a = new ToolLoopAgent({
    model,
    instructions: "You are a stablecoin treasury assistant for an agent that pays and gets paid in Circle USDC/EURC. "
      + "Use the tools to answer with facts and cite the data date. Before any decision about a counterparty, call counterpartyGuard. "
      + "Each tool call costs real USDC: call each tool at most once unless the user asks for more.",
    tools,
    stopWhen: stepCountIs(6),
    toolCallConcurrency: 1,
  });
  const result = await a.generate({ prompt });
  console.log(result.text);
  console.error(`[x402] this run spent ${usd(payer.spentThisSession)} of its ${usd(payer.budget!)} budget (model ${model})`);
}

const [cmd, ...argv] = process.argv.slice(2);
(cmd === "agent" ? agent : cmd === "guard" ? guard : async () => { throw new BIQError(USAGE); })(argv).catch((e: unknown) => {
  const charged = e instanceof BIQError && e.charged;
  console.error(`error: ${(e as Error).message}`);
  process.exitCode = charged ? 1 : 2;
});
