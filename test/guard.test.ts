import { describe, expect, it } from "vitest";
import { assess, formatReport, normalizeAddresses, type EventsPage, type SnapshotRow } from "../src/guard.js";
import { fixture, NOW } from "./helpers.js";

// Real Blockchain IQ responses captured 2026-12-01 (paid calls); events trimmed to the 6 newest.
const snapshots: SnapshotRow[] = fixture("stablecoins.json").data;
const events: EventsPage = fixture("events-base-usdc-blacklist.json").data;
const baseUsdc = () => structuredClone(snapshots.find((r) => r.chain === "base" && r.token === "USDC")!);
const FROZEN = normalizeAddresses([events.events[0].subject!])[0]; // blacklisted by Circle on Base, 2026-11-19
const CLEAN = normalizeAddresses(["0x617dA9383fbA67e86137BC4924b8b7E400fB7C9e"])[0];

const run = (o: { addresses?: `0x${string}`[]; snapshot?: SnapshotRow; events?: EventsPage; live?: Record<string, boolean | null> } = {}) =>
  assess({
    chain: "base", token: "USDC", addresses: o.addresses ?? [CLEAN], snapshot: o.snapshot ?? baseUsdc(),
    events: o.events ?? events, blacklistedNow: o.live ?? { [CLEAN]: false, [FROZEN]: true }, now: NOW,
  });

describe("counterparty guard", () => {
  it("PROCEEDs for a clean address on the real snapshot", () => {
    const r = run();
    expect(r.verdict).toBe("PROCEED");
    expect(r.reasons).toEqual([]);
    expect(r.addresses[0]).toMatchObject({ status: "CLEAR", blacklistedNow: false, history: [] });
    expect(r.context.join("\n")).toMatch(/supply \$4\.24B/);
    expect(r.dataAsOf).toBe("2026-11-30");
  });

  it("HOLDs for an address Circle blacklisted, with the dated tx", () => {
    const r = run({ addresses: [CLEAN, FROZEN] });
    expect(r.verdict).toBe("HOLD");
    const f = r.addresses.find((a) => a.address === FROZEN)!;
    expect(f.status).toBe("FROZEN");
    expect(f.history[0]).toMatchObject({ event: "Blacklisted", time: "2026-11-19T14:48:16.000Z", tx: events.events[0].tx });
    expect(formatReport(r)).toMatch(/^HOLD {2}USDC on base/);
  });

  it("HOLDs on a live blacklisting older than the event window", () => {
    const r = run({ live: { [CLEAN]: true } });
    expect(r.verdict).toBe("HOLD");
    expect(r.addresses[0].note).toMatch(/outside the event window/);
  });

  it("CAUTIONs for an address blacklisted and later removed", () => {
    const ev = structuredClone(events);
    ev.events.unshift({ ...ev.events[0], event: "UnBlacklisted", time: "2026-11-25T10:00:00.000Z", day: "2026-11-25", tx: "0x01" });
    const r = run({ addresses: [FROZEN], events: ev, live: { [FROZEN]: false } });
    expect(r.verdict).toBe("CAUTION");
    expect(r.addresses[0].status).toBe("WAS_FROZEN");
    expect(r.addresses[0].history.map((h) => h.event)).toEqual(["Blacklisted", "UnBlacklisted"]);
  });

  it("falls back to the event history when the live read is unavailable", () => {
    expect(run({ addresses: [FROZEN], live: {} }).addresses[0].status).toBe("FROZEN");
    const r = run({ live: {} });
    expect(r.verdict).toBe("CAUTION");
    expect(r.reasons[0]).toMatch(/not verified on chain/);
  });

  it("HOLDs when the token is paused", () => {
    const s = baseUsdc();
    s.paused = true;
    expect(run({ snapshot: s }).reasons).toContain("USDC on base is PAUSED: transfers revert");
  });

  it("HOLDs when the data names a contract other than Circle's", () => {
    const s = baseUsdc();
    s.contract = "0x0000000000000000000000000000000000000001";
    expect(run({ snapshot: s }).verdict).toBe("HOLD");
  });

  it("CAUTIONs on a recent upgrade, stale data, gaps, a second page or a supply run", () => {
    const checks: [(s: SnapshotRow, e: EventsPage) => void, RegExp][] = [
      [(s) => (s.lastUpgradeAt = "2026-11-20T00:00:00.000Z"), /upgraded 2026-11-20/],
      [(s) => (s.asOfDay = "2026-11-25"), /stale/],
      [(s) => (s.openGaps = 2), /2 open data gap/],
      [(_, e) => e.gaps.push({ chain: "base", token: "USDC", day: "2026-11-30", reason: "rpc" }), /incomplete day.*2026-11-30/],
      [(_, e) => (e.nextCursor = "abc"), /only the newest page/],
      [(s) => (s.supplyChange.d7 = -s.totalSupply * 0.2), /supply fell .*run signal/],
    ];
    for (const [alter, msg] of checks) {
      const s = baseUsdc();
      const e = structuredClone(events);
      alter(s, e);
      const r = run({ snapshot: s, events: e });
      expect(r.verdict, String(msg)).toBe("CAUTION");
      expect(r.reasons.join("\n")).toMatch(msg);
    }
  });

  it("normalizes, checksums and de-duplicates addresses; rejects junk", () => {
    expect(normalizeAddresses([CLEAN.toLowerCase(), CLEAN])).toEqual([CLEAN]);
    expect(() => normalizeAddresses(["0x123"])).toThrow(/not an EVM address/);
  });

  it("matches every pinned Circle contract in the real snapshot", () => {
    for (const s of snapshots) {
      const r = assess({ chain: s.chain as any, token: s.token as any, addresses: [CLEAN], snapshot: s, events, blacklistedNow: { [CLEAN]: false }, now: NOW });
      expect(r.reasons.join(), `${s.chain} ${s.token}`).not.toMatch(/not Circle's/);
    }
  });
});
