import { describe, expect, it, vi } from "vitest";
import type { FarcasterLookup } from "./farcaster";
import {
  buildFarcasterSliceReport,
  createResultCache,
  deriveDiscoveryState,
  deriveFarcasterSliceState,
  mergeSliceStates,
  type DiscoveryHoles,
} from "./farcaster-tv-aggregator";

/**
 * The /tv half of issue #2.
 *
 * On /members the lie was about named people and somebody would eventually
 * squint at it. Here it was a `0` inside an aggregate that adds up — the feed
 * still returned 407 items from other sources, so nothing looked wrong, and an
 * aggregate that adds up is precisely what nobody audits. These pin the rule
 * that stops a failed read from being counted as "nobody holds anything".
 */

const found = (fid: number): FarcasterLookup => ({
  status: "found",
  profile: {
    fid,
    username: `u${fid}`,
    displayName: null,
    pfpUrl: null,
    followerCount: 0,
    followingCount: 0,
    bio: null,
  },
});
const absent = (): FarcasterLookup => ({ status: "absent" });
const unavailable = (reason = "Neynar rejected the API key (HTTP 401)"): FarcasterLookup => ({
  status: "unavailable",
  reason,
});

describe("deriveFarcasterSliceState", () => {
  it("ok when every lookup answered with a profile", () => {
    expect(deriveFarcasterSliceState([found(1), found(2)])).toEqual({ status: "ok" });
  });

  it("ok when every lookup answered and the answer was nobody", () => {
    // A real zero. Nobody in this set has a Farcaster account, and we know it
    // because we asked. This one is allowed to be reported as zero.
    expect(deriveFarcasterSliceState([absent(), absent()])).toEqual({ status: "ok" });
  });

  it("unavailable when nothing could be read — the production failure", () => {
    const state = deriveFarcasterSliceState([unavailable(), unavailable()]);
    expect(state.status).toBe("unavailable");
    expect((state as { reason: string }).reason).toMatch(/key/i);
  });

  it("incomplete when only some could be read, and says how many were lost", () => {
    // The most dangerous case: the counts are non-zero, so the payload looks
    // healthier than the previous case while still being a lower bound.
    const state = deriveFarcasterSliceState([found(1), unavailable(), absent()]);
    expect(state.status).toBe("incomplete");
    expect((state as { unresolvedWallets: number }).unresolvedWallets).toBe(1);
  });

  it("never reports ok when any lookup failed", () => {
    // The regression in one line.
    expect(deriveFarcasterSliceState([found(1), found(2), unavailable()]).status).not.toBe("ok");
    expect(deriveFarcasterSliceState([absent(), unavailable()]).status).not.toBe("ok");
    expect(deriveFarcasterSliceState([unavailable()]).status).not.toBe("ok");
  });

  it("does not confuse 'no wallets to check' with 'reads failed'", () => {
    // Nothing was asked because there was nothing to ask about. That is not a
    // failure, and calling it one would cry wolf on every empty creator set.
    expect(deriveFarcasterSliceState([])).toEqual({ status: "ok" });
  });

  it("carries a reason even when the lookup supplied an empty one", () => {
    const state = deriveFarcasterSliceState([unavailable("")]);
    expect((state as { reason: string }).reason).toBeTruthy();
  });

  it("reports the first failure's reason, not a generic one", () => {
    const state = deriveFarcasterSliceState([unavailable("socket hang up"), found(1)]);
    expect((state as { reason: string }).reason).toBe("socket hang up");
  });
});

describe("buildFarcasterSliceReport — a failed read has no number to quote", () => {
  const counts = { items: 12, creators: 3, coins: 9, nfts: 0 };

  it("ok: the counts are present and unqualified", () => {
    const report = buildFarcasterSliceReport({ status: "ok" }, counts);
    expect(report).toEqual({ status: "ok", items: 12, creators: 3, coins: 9, nfts: 0 });
  });

  it("unavailable: there is NO count field at all", () => {
    // This is the whole point. `report.coins ?? 0` cannot be written, because
    // `coins` does not exist on this branch — there is nothing to default.
    const report = buildFarcasterSliceReport({ status: "unavailable", reason: "key" }, counts);
    expect(report).toEqual({ status: "unavailable", reason: "key" });
    expect(Object.keys(report)).not.toContain("coins");
    expect(Object.keys(report)).not.toContain("items");
    expect(Object.keys(report)).not.toContain("creators");
    expect(Object.keys(report)).not.toContain("nfts");
  });

  it("unavailable: the counts are dropped even when they are non-zero", () => {
    // A partial fetch that then failed must not leak its partial numbers as
    // though they were an answer.
    const report = buildFarcasterSliceReport(
      { status: "unavailable", reason: "socket hang up" },
      { items: 99, creators: 99, coins: 99, nfts: 99 },
    );
    expect(JSON.stringify(report)).not.toContain("99");
  });

  it("incomplete: counts are present but named as a lower bound", () => {
    const report = buildFarcasterSliceReport(
      { status: "incomplete", reason: "key", unresolvedWallets: 2 },
      counts,
    );
    // No bare `coins`/`items` that could be quoted as a total.
    expect(Object.keys(report)).not.toContain("coins");
    expect(Object.keys(report)).not.toContain("items");
    expect(report).toMatchObject({
      status: "incomplete",
      unresolvedWallets: 2,
      itemsSoFar: 12,
      coinsSoFar: 9,
    });
  });

  it("a real zero still renders as a zero", () => {
    // The legitimate case must survive: we asked, nobody holds anything.
    const report = buildFarcasterSliceReport(
      { status: "ok" },
      { items: 0, creators: 0, coins: 0, nfts: 0 },
    );
    expect(report).toEqual({ status: "ok", items: 0, creators: 0, coins: 0, nfts: 0 });
  });
});

/**
 * GNARS-23: the zero that came from BEFORE Neynar.
 *
 * Every Gnars NFT balance read was rate-limited (HTTP 429), each failure was
 * written down as "0 NFTs", nobody qualified, the allowlist had no wallets to
 * look up, and the slice said `ok` with 0 creators.
 */
const healthy = (over: Partial<DiscoveryHoles> = {}): DiscoveryHoles => ({
  failedSources: [],
  sourcesAsked: 2,
  balanceReads: 200,
  balanceReadsFailed: 0,
  profilesFailed: 0,
  ...over,
});

describe("deriveDiscoveryState", () => {
  it("ok when every source and every balance answered", () => {
    expect(deriveDiscoveryState(healthy())).toEqual({ status: "ok" });
  });

  it("unavailable when every balance read failed — the production failure", () => {
    const state = deriveDiscoveryState(
      healthy({ balanceReadsFailed: 200, firstReason: "HTTP request failed. Status: 429" }),
    );
    expect(state.status).toBe("unavailable");
    expect((state as { reason: string }).reason).toMatch(/429/);
  });

  it("unavailable when every candidate source failed", () => {
    const state = deriveDiscoveryState(
      healthy({
        failedSources: ["Zora coin holders (page 1)", "Builder subgraph NFT holders"],
        balanceReads: 0,
      }),
    );
    expect(state.status).toBe("unavailable");
  });

  it("incomplete when some reads failed, counting the holes", () => {
    const state = deriveDiscoveryState(healthy({ balanceReadsFailed: 3, profilesFailed: 2 }));
    expect(state).toMatchObject({ status: "incomplete", unresolvedWallets: 5 });
  });

  it("incomplete when one source failed even if nothing else did", () => {
    const state = deriveDiscoveryState(
      healthy({ failedSources: ["Builder subgraph NFT holders"] }),
    );
    expect(state.status).toBe("incomplete");
  });

  it("ok when there was nothing to read — not a failure", () => {
    expect(deriveDiscoveryState(healthy({ balanceReads: 0 }))).toEqual({ status: "ok" });
  });
});

describe("mergeSliceStates", () => {
  const ok = { status: "ok" } as const;
  const gone = { status: "unavailable", reason: "429" } as const;
  const part = (n: number) =>
    ({ status: "incomplete", reason: `r${n}`, unresolvedWallets: n }) as const;

  it("a broken discovery is not rescued by a healthy (empty) Neynar answer", () => {
    expect(mergeSliceStates(gone, ok)).toEqual(gone);
    expect(mergeSliceStates(ok, gone)).toEqual(gone);
  });

  it("the worse verdict wins", () => {
    expect(mergeSliceStates(part(1), gone).status).toBe("unavailable");
    expect(mergeSliceStates(ok, part(2))).toEqual(part(2));
    expect(mergeSliceStates(ok, ok)).toEqual(ok);
  });

  it("two partial reads add their holes", () => {
    expect(mergeSliceStates(part(1), part(2))).toMatchObject({
      status: "incomplete",
      unresolvedWallets: 3,
    });
  });
});

describe("createResultCache — a failed result is not kept for 15 minutes", () => {
  const OK_TTL = 15 * 60_000;
  const FAILURE_TTL = 60_000;
  type Result = { ok: boolean; n: number };

  function setup() {
    let t = 1_000_000;
    const cache = createResultCache<Result>({
      okTtlMs: OK_TTL,
      failureTtlMs: FAILURE_TTL,
      isComplete: (r) => r.ok,
      now: () => t,
    });
    const advance = (ms: number) => {
      t += ms;
    };
    const loadOnce = (value: Result) => vi.fn(async () => ({ value, fetchedAt: t }));
    return { cache, advance, loadOnce };
  }

  it("keeps a complete result for 15 minutes", async () => {
    const { cache, advance, loadOnce } = setup();
    const load = loadOnce({ ok: true, n: 1 });

    expect(await cache.get(load)).toEqual({
      value: { ok: true, n: 1 },
      staleSince: null,
      source: "load",
    });
    advance(OK_TTL - 1_000);
    expect((await cache.get(load)).source).toBe("memory");
    expect(load).toHaveBeenCalledTimes(1);

    advance(2_000);
    await cache.get(load);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("holds a failed result for about 60 s, not 15 minutes", async () => {
    const { cache, advance, loadOnce } = setup();
    const failing = loadOnce({ ok: false, n: 0 });

    const first = await cache.get(failing);
    expect(first.value).toEqual({ ok: false, n: 0 });
    expect(first.staleSince).toBeNull();

    advance(FAILURE_TTL - 1_000);
    await cache.get(failing);
    expect(failing).toHaveBeenCalledTimes(1); // no call storm while the source is down

    advance(2_000);
    await cache.get(failing);
    expect(failing).toHaveBeenCalledTimes(2); // retried after ~60 s, long before 15 min
  });

  it("serves the last complete result, marked stale, while the source fails", async () => {
    const { cache, advance, loadOnce } = setup();
    const good = loadOnce({ ok: true, n: 7 });
    await cache.get(good);
    const goodAt = (await good.mock.results[0].value).fetchedAt;

    advance(OK_TTL + 1_000);
    const failing = loadOnce({ ok: false, n: 0 });
    const served = await cache.get(failing);
    expect(served.value).toEqual({ ok: true, n: 7 });
    expect(served.staleSince).toBe(goodAt);

    advance(FAILURE_TTL + 1_000);
    const recovered = loadOnce({ ok: true, n: 8 });
    expect(await cache.get(recovered)).toMatchObject({
      value: { ok: true, n: 8 },
      staleSince: null,
    });
  });

  it("treats a complete entry older than 15 minutes (failed revalidation) as stale", async () => {
    const { cache, advance } = setup();
    const old = { value: { ok: true, n: 3 }, fetchedAt: 0 };
    advance(OK_TTL);
    const load = vi.fn(async () => old);

    expect(await cache.get(load)).toMatchObject({ value: { ok: true, n: 3 }, staleSince: 0 });
    advance(FAILURE_TTL - 1_000);
    await cache.get(load);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("falls back to the last complete result when the load throws, and rethrows without one", async () => {
    const { cache, advance, loadOnce } = setup();
    const boom = vi.fn(async (): Promise<{ value: Result; fetchedAt: number }> => {
      throw new Error("source down");
    });
    await expect(cache.get(boom)).rejects.toThrow("source down");

    await cache.get(loadOnce({ ok: true, n: 2 }));
    advance(OK_TTL + 1_000);
    const served = await cache.get(boom);
    expect(served.value).toEqual({ ok: true, n: 2 });
    expect(served.staleSince).not.toBeNull();
  });

  it("shares one in-flight load between concurrent callers", async () => {
    const { cache, loadOnce } = setup();
    const load = loadOnce({ ok: true, n: 1 });
    await Promise.all([cache.get(load), cache.get(load), cache.get(load)]);
    expect(load).toHaveBeenCalledTimes(1);
  });
});
