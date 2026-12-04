import "server-only";
import { cache as reactCache } from "react";
import { unstable_cache } from "next/cache";
import { getCoin, getCoinHolders, getProfile } from "@zoralabs/coins-sdk";
import { createPublicClient, fallback, http, parseAbi } from "viem";
import { base } from "viem/chains";
import { DAO_ADDRESSES, GNARS_CREATOR_ALLOWLIST } from "@/lib/config";
import { subgraphQuery } from "@/lib/subgraph";
import { configureZoraServerSdk } from "@/lib/zora-server-key";
import {
  fetchFarcasterProfilesByAddress,
  fetchFarcasterProfilesByAddressUncached,
  fetchFarcasterUserCoins,
  fetchFarcasterUserCoinsUncached,
  fetchFarcasterUserNFTs,
  lookupProfile,
  type FarcasterLookup,
  type FarcasterNftHolding,
  type FarcasterProfile,
  type FarcasterTokenBalance,
} from "@/services/farcaster";

const GNARS_COIN_ADDRESS = "0x0cf0c3b75d522290d7d12c74d7f1f0cc47ccb23b";
const GNARS_NFT_ADDRESS = DAO_ADDRESSES.token;

const MIN_NFT_BALANCE = 1;

const MAX_CONCURRENT_PROFILE_FETCHES = 10;
const MAX_CONCURRENT_COIN_FETCHES = 15;
const MAX_CONCURRENT_FARCASTER_FETCHES = 6;
const MAX_FARCASTER_HOLDINGS_PER_USER = 6;
const MAX_FARCASTER_USERS = 40;

const CACHE_REVALIDATE_SECONDS = 60 * 15;
/**
 * How long a failed result holds back new attempts. Short on purpose: long
 * enough that an outage does not turn every request into a fresh burst of
 * Zora/Neynar/subgraph reads, short enough that recovery shows up within a minute.
 */
const FAILURE_HOLD_SECONDS = 60;
// v3: entries carry `fetchedAt`, and only complete results are ever stored.
const FARCASTER_TV_CACHE_KEY = "farcaster-tv-aggregator:v3";

// RPC client - server-side ALCHEMY_API_KEY only (never a NEXT_PUBLIC_ key).
// The public Base RPC sits behind it: an Alchemy key over its monthly cap answers
// every balanceOf with 429, and that was emptying the whole creator list (GNARS-23).
const alchemyKey = process.env.ALCHEMY_API_KEY;
const PUBLIC_BASE_RPC = "https://mainnet.base.org";

const viemClient = createPublicClient({
  chain: base,
  transport: alchemyKey
    ? fallback([http(`https://base-mainnet.g.alchemy.com/v2/${alchemyKey}`), http(PUBLIC_BASE_RPC)])
    : http(PUBLIC_BASE_RPC),
});

const erc721Abi = parseAbi(["function balanceOf(address owner) view returns (uint256)"]);

export interface QualifiedCreator {
  handle: string;
  avatarUrl: string | null;
  coinBalance: number;
  nftBalance: number;
  wallets: string[];
}

export interface TVItemData {
  id: string;
  title: string;
  creator: string;
  creatorName?: string;
  creatorAvatar?: string;
  symbol?: string;
  imageUrl?: string;
  videoUrl?: string;
  coinAddress?: string;
  marketCap?: number;
  uniqueHolders?: number;
  poolCurrencyTokenAddress?: string;
  createdAt?: string;
  isDroposal?: boolean;
  priceEth?: string;
  proposalNumber?: number;
  farcasterFid?: number;
  farcasterUsername?: string;
  farcasterFollowerCount?: number;
  farcasterType?: "coin" | "nft";
  creatorCoinBalance?: number;
}

/**
 * Whether the Farcaster slice of the feed is a COUNT or a GUESS — issue #2.
 *
 * The counts below are only meaningful when every address lookup answered.
 * When some (or all) could not be asked, a `0` is not "nobody holds anything",
 * it is "we do not know" — and on this surface that distinction is invisible
 * without saying so, because the feed still returns hundreds of items from
 * other sources and therefore looks healthy. An aggregate that adds up is the
 * kind of number nobody audits.
 */
export type FarcasterSliceState =
  | { status: "ok" }
  | { status: "incomplete"; reason: string; unresolvedWallets: number }
  | { status: "unavailable"; reason: string };

/**
 * The Farcaster numbers, shaped so a failed read has NO NUMBER to offer.
 *
 * The counts exist only on the branches where they mean something. On
 * `unavailable` there is no field to read, so the tempting
 * `stats.farcasterCoins ?? 0` cannot be written — there is nothing to put
 * there. Design that prevents the mistake beats design that documents it.
 *
 * On `incomplete` the fields are suffixed `SoFar` because they are a lower
 * bound, not a total, and a bare `coins: 3` next to a reason nobody read is
 * how a partial number gets quoted as a complete one.
 */
export type FarcasterSliceReport =
  | { status: "ok"; items: number; creators: number; coins: number; nfts: number }
  | {
      status: "incomplete";
      reason: string;
      unresolvedWallets: number;
      itemsSoFar: number;
      creatorsSoFar: number;
      coinsSoFar: number;
      nftsSoFar: number;
    }
  | { status: "unavailable"; reason: string };

/** Fold the read verdict and the counts into one value that cannot lie. */
export function buildFarcasterSliceReport(
  state: FarcasterSliceState,
  counts: { items: number; creators: number; coins: number; nfts: number },
): FarcasterSliceReport {
  if (state.status === "unavailable") {
    return { status: "unavailable", reason: state.reason };
  }
  if (state.status === "incomplete") {
    return {
      status: "incomplete",
      reason: state.reason,
      unresolvedWallets: state.unresolvedWallets,
      itemsSoFar: counts.items,
      creatorsSoFar: counts.creators,
      coinsSoFar: counts.coins,
      nftsSoFar: counts.nfts,
    };
  }
  return { status: "ok", ...counts };
}

/**
 * Everything the creator discovery could NOT read — GNARS-23.
 *
 * Discovery runs before any Farcaster lookup: Zora coin holders and subgraph
 * NFT holders become candidates, candidates become wallets, wallets get a
 * Gnars NFT balance, and only holders go on to Neynar. Every step used to
 * swallow its errors, and an unread balance was written down as `0`. With the
 * RPC rate-limited, nobody qualified, only the wallet-less allowlist remained,
 * Neynar was never asked, and the slice reported `ok` with 0 creators.
 */
export interface DiscoveryHoles {
  /** Candidate sources that failed outright (e.g. "Zora coin holders"). */
  failedSources: string[];
  /** How many sources discovery tried. */
  sourcesAsked: number;
  /** Wallets whose Gnars NFT balance was asked for. */
  balanceReads: number;
  /** Of those, how many came back as an error rather than a number. */
  balanceReadsFailed: number;
  /** Candidates dropped because their Zora profile could not be read. */
  profilesFailed: number;
  /** First error seen, so the verdict says why. */
  firstReason?: string;
}

export function deriveDiscoveryState(holes: DiscoveryHoles): FarcasterSliceState {
  const allSourcesFailed =
    holes.sourcesAsked > 0 && holes.failedSources.length >= holes.sourcesAsked;
  const allBalancesFailed =
    holes.balanceReads > 0 && holes.balanceReadsFailed >= holes.balanceReads;

  if (allSourcesFailed) {
    return {
      status: "unavailable",
      reason: `Creator discovery failed (${holes.failedSources.join(", ")}): ${holes.firstReason || "no response"}`,
    };
  }
  if (allBalancesFailed) {
    return {
      status: "unavailable",
      reason: `Could not read Gnars NFT balances: ${holes.firstReason || "no response"}`,
    };
  }

  const unresolved = holes.balanceReadsFailed + holes.profilesFailed;
  if (unresolved === 0 && holes.failedSources.length === 0) return { status: "ok" };

  const parts = [
    holes.failedSources.length > 0 && `source failed: ${holes.failedSources.join(", ")}`,
    holes.balanceReadsFailed > 0 && `${holes.balanceReadsFailed} NFT balance reads failed`,
    holes.profilesFailed > 0 && `${holes.profilesFailed} Zora profiles unreadable`,
  ].filter(Boolean);
  return {
    status: "incomplete",
    reason: `Creator discovery incomplete (${parts.join("; ")}): ${holes.firstReason || "no response"}`,
    unresolvedWallets: unresolved,
  };
}

/** The worse of two verdicts wins; two holes add up. */
export function mergeSliceStates(
  a: FarcasterSliceState,
  b: FarcasterSliceState,
): FarcasterSliceState {
  if (a.status === "unavailable") return a;
  if (b.status === "unavailable") return b;
  if (a.status === "incomplete" && b.status === "incomplete") {
    return {
      status: "incomplete",
      reason: `${a.reason}; ${b.reason}`,
      unresolvedWallets: a.unresolvedWallets + b.unresolvedWallets,
    };
  }
  if (a.status === "incomplete") return a;
  return b;
}

/** The Zora SDK answers `{ error }` instead of throwing; pull it out of any result shape. */
function sdkError(result: unknown): unknown {
  return result && typeof result === "object" && "error" in result
    ? (result as { error?: unknown }).error
    : undefined;
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return err.message.split("\n")[0];
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err).slice(0, 200);
  } catch {
    return "unknown error";
  }
}

export interface FarcasterTVData {
  qualifiedCreators: QualifiedCreator[];
  items: TVItemData[];
  stats: { creators: number; coins: number; nfts: number };
  /** Read this before trusting `stats`. */
  farcaster: FarcasterSliceState;
  durationMs: number;
  /** When this result was computed (epoch ms). */
  fetchedAt: number;
  cache: { source: "memory" | "next" };
  /**
   * Set when the latest attempt failed and this is the last complete result
   * instead. Never cache it downstream: it is served only until a retry works.
   */
  stale: { since: number } | null;
}

interface CandidateCreator {
  handle: string;
  avatarUrl: string | null;
  coinBalance: number;
  wallets: string[];
}

interface TokenBalanceNode {
  balance: string;
  ownerProfile?: {
    __typename?: string;
    handle?: string;
    avatar?: {
      previewImage?: {
        medium?: string;
        small?: string;
      };
    };
  };
}

interface TokenBalanceEdge {
  node?: TokenBalanceNode;
}

interface LinkedWalletEdge {
  node?: { walletAddress?: string };
}

interface ZoraProfileWithWallets {
  publicWallet?: { walletAddress?: string };
  linkedWallets?: { edges?: LinkedWalletEdge[] };
}

interface CoinMedia {
  mimeType?: string;
  previewImage?: { url?: string; medium?: string; small?: string } | string;
  originalUri?: string;
  animationUrl?: string;
  videoUrl?: string;
  image?: string;
}

interface CoinNode {
  address?: string;
  contract?: string;
  name?: string;
  displayName?: string;
  symbol?: string;
  createdAt?: string;
  marketCap?: number;
  uniqueHolders?: number;
  poolCurrencyToken?: { address?: string };
  creatorProfile?: {
    handle?: string;
    avatar?: { previewImage?: { medium?: string; small?: string } };
  };
  mediaContent?: CoinMedia;
  media?: CoinMedia;
}

interface FarcasterCreatorMatch {
  profile: FarcasterProfile;
}

type FarcasterTVPayload = Omit<FarcasterTVData, "cache" | "stale">;

/**
 * Thrown from inside an `unstable_cache` callback so an incomplete result is
 * never stored there. Next does not cache a callback that throws, and when a
 * background revalidation throws it keeps serving the previous (complete) entry.
 */
class IncompleteResult<T> extends Error {
  constructor(readonly payload: T) {
    super("Incomplete result: not cached");
    this.name = "IncompleteResult";
  }
}

async function unwrapIncomplete<T>(load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (err) {
    if (err instanceof IncompleteResult) return err.payload as T;
    throw err;
  }
}

export interface TimedResult<T> {
  value: T;
  /** When the value was computed (epoch ms) — may be older than the load call. */
  fetchedAt: number;
}

export interface ServedResult<T> {
  value: T;
  /** Set when `value` is the last complete result, served because the latest attempt failed. */
  staleSince: number | null;
  source: "memory" | "load";
}

/**
 * In-memory policy for one expensive aggregate:
 * - a complete result is reused until `okTtlMs` after it was computed;
 * - a failed attempt (incomplete result, an entry older than `okTtlMs`, or a
 *   throw) holds back new attempts for `failureTtlMs` only;
 * - while failing, the last complete result is served, marked stale. Without
 *   one, the incomplete result is served as is — it carries its own failure
 *   verdict, never a zero. A throw with no complete result to fall back on
 *   propagates.
 * Concurrent callers share one in-flight load.
 */
export function createResultCache<T>(options: {
  okTtlMs: number;
  failureTtlMs: number;
  isComplete: (value: T) => boolean;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  let fresh: { value: T; expiresAt: number } | null = null;
  let lastGood: TimedResult<T> | null = null;
  let lastIncomplete: T | null = null;
  let holdUntil = 0;
  let inflight: Promise<ServedResult<T>> | null = null;

  const fallback = (source: ServedResult<T>["source"]): ServedResult<T> | null => {
    if (lastGood) return { value: lastGood.value, staleSince: lastGood.fetchedAt, source };
    if (lastIncomplete !== null) return { value: lastIncomplete, staleSince: null, source };
    return null;
  };

  const record = (result: TimedResult<T>): ServedResult<T> => {
    const t = now();
    const complete = options.isComplete(result.value);
    if (complete && (!lastGood || result.fetchedAt >= lastGood.fetchedAt)) lastGood = result;
    if (complete && t - result.fetchedAt < options.okTtlMs) {
      fresh = { value: result.value, expiresAt: result.fetchedAt + options.okTtlMs };
      lastIncomplete = null;
      holdUntil = 0;
      return { value: result.value, staleSince: null, source: "load" };
    }
    fresh = null;
    lastIncomplete = complete ? null : result.value;
    holdUntil = t + options.failureTtlMs;
    return fallback("load")!;
  };

  return {
    async get(load: () => Promise<TimedResult<T>>): Promise<ServedResult<T>> {
      const t = now();
      if (fresh && t < fresh.expiresAt) {
        return { value: fresh.value, staleSince: null, source: "memory" };
      }
      if (t < holdUntil) {
        const held = fallback("memory");
        if (held) return held;
      }
      if (inflight) return inflight;
      inflight = load()
        .then(record, (err: unknown) => {
          if (!lastGood) throw err;
          fresh = null;
          holdUntil = now() + options.failureTtlMs;
          return fallback("load")!;
        })
        .finally(() => {
          inflight = null;
        });
      return inflight;
    },
  };
}

/**
 * Run promises with a concurrency limit.
 */
async function runWithConcurrency<T, R>(
  items: T[],
  fn: (item: T) => Promise<R>,
  concurrency: number,
): Promise<R[]> {
  const results: R[] = [];
  const executing: Promise<void>[] = [];

  for (const item of items) {
    const p = fn(item).then((result) => {
      results.push(result);
    });

    executing.push(p);

    if (executing.length >= concurrency) {
      await Promise.race(executing);
      for (let i = executing.length - 1; i >= 0; i--) {
        const settled = await Promise.race([executing[i].then(() => true), Promise.resolve(false)]);
        if (settled) {
          executing.splice(i, 1);
        }
      }
    }
  }

  await Promise.all(executing);
  return results;
}

/**
 * Gnars NFT balance per wallet. A wallet whose read failed is ABSENT from the
 * map — never `0` — and is counted in `holes.balanceReadsFailed`.
 */
async function batchCheckNftBalances(
  wallets: string[],
  holes: DiscoveryHoles,
): Promise<Map<string, number>> {
  if (wallets.length === 0) return new Map();
  holes.balanceReads += wallets.length;

  const noteFailure = (err: unknown) => {
    holes.balanceReadsFailed++;
    holes.firstReason ??= errorMessage(err);
  };

  try {
    const contracts = wallets.map((wallet) => ({
      address: GNARS_NFT_ADDRESS as `0x${string}`,
      abi: erc721Abi,
      functionName: "balanceOf" as const,
      args: [wallet as `0x${string}`],
    }));

    const results = await viemClient.multicall({
      contracts,
      allowFailure: true,
    });

    const balances = new Map<string, number>();

    for (let i = 0; i < wallets.length; i++) {
      const result = results[i];
      if (result.status === "success") {
        balances.set(wallets[i].toLowerCase(), Number(result.result));
      } else {
        noteFailure(result.error);
      }
    }

    return balances;
  } catch (err) {
    console.warn("[farcaster-tv] Multicall failed, falling back to individual calls:", err);
    const balances = new Map<string, number>();
    await Promise.all(
      wallets.map(async (wallet) => {
        try {
          const balance = await viemClient.readContract({
            address: GNARS_NFT_ADDRESS as `0x${string}`,
            abi: erc721Abi,
            functionName: "balanceOf",
            args: [wallet as `0x${string}`],
          });
          balances.set(wallet.toLowerCase(), Number(balance));
        } catch (readErr) {
          noteFailure(readErr);
        }
      }),
    );
    return balances;
  }
}

async function fetchCandidateCreators(holes: DiscoveryHoles): Promise<CandidateCreator[]> {
  const candidates: CandidateCreator[] = [];
  const seenHandles = new Set<string>();
  holes.sourcesAsked++;

  let cursor: string | undefined;
  let page = 1;

  while (page <= 10) {
    try {
      const result = await getCoinHolders({
        address: GNARS_COIN_ADDRESS as `0x${string}`,
        chainId: 8453,
        count: 50,
        after: cursor,
      });
      // The SDK returns `{ error }` instead of throwing; an empty page from a
      // failed call is not "no more holders".
      const holdersError = sdkError(result);
      if (holdersError || !result?.data?.zora20Token) {
        throw new Error(
          holdersError ? errorMessage(holdersError) : "Zora returned no coin holder data",
        );
      }

      const tokenBalances = result?.data?.zora20Token?.tokenBalances;
      const edges = tokenBalances?.edges || [];
      const pageInfo = tokenBalances?.pageInfo;

      for (const edge of edges as TokenBalanceEdge[]) {
        const node = edge.node;
        if (!node) continue;

        const profile = node.ownerProfile;
        const hasZoraAccount = profile?.__typename === "GraphQLAccountProfile";
        const handle = profile?.handle;

        if (!hasZoraAccount || !handle || seenHandles.has(handle)) continue;
        seenHandles.add(handle);

        const rawBalance = node.balance || "0";
        const balanceNum = Number(BigInt(rawBalance)) / 1e18;

        const avatarUrl =
          profile?.avatar?.previewImage?.medium || profile?.avatar?.previewImage?.small || null;

        candidates.push({
          handle,
          avatarUrl,
          coinBalance: balanceNum,
          wallets: [],
        });
      }

      if (!pageInfo?.hasNextPage) break;
      cursor = pageInfo.endCursor;
      page++;
    } catch (err) {
      console.warn("[farcaster-tv] Failed to fetch coin holders page:", err);
      holes.failedSources.push(`Zora coin holders (page ${page})`);
      holes.firstReason ??= errorMessage(err);
      break;
    }
  }

  return candidates;
}

const MAX_NFT_HOLDER_CANDIDATES = 200;

/**
 * Discover creators by Gnars NFT ownership via Builder DAO subgraph.
 * Resolves NFT holder wallets to Zora profiles.
 */
async function fetchNftHolderCandidates(
  excludeHandles: Set<string>,
  holes: DiscoveryHoles,
): Promise<CandidateCreator[]> {
  const dao = GNARS_NFT_ADDRESS.toLowerCase();
  holes.sourcesAsked++;
  const PAGE_SIZE = 200;

  // Query Builder DAO subgraph for top NFT holders
  const query = /* GraphQL */ `
    query TopNftHolders($dao: ID!, $first: Int!) {
      daotokenOwners(
        where: { dao: $dao }
        orderBy: daoTokenCount
        orderDirection: desc
        first: $first
      ) {
        owner
        daoTokenCount
      }
    }
  `;

  let holders: Array<{ owner: string; daoTokenCount: number }> = [];
  try {
    const result = await subgraphQuery<{
      daotokenOwners: Array<{ owner: string; daoTokenCount: number }>;
    }>(query, { dao, first: PAGE_SIZE });
    holders = result.daotokenOwners || [];
  } catch (err) {
    console.warn("[farcaster-tv] Failed to fetch NFT holders from subgraph:", err);
    holes.failedSources.push("Builder subgraph NFT holders");
    holes.firstReason ??= errorMessage(err);
    return [];
  }

  // Resolve wallets to Zora profiles
  const candidates: CandidateCreator[] = [];

  await runWithConcurrency(
    holders.slice(0, MAX_NFT_HOLDER_CANDIDATES),
    async (holder) => {
      try {
        const profileResult = await getProfile({ identifier: holder.owner });
        const profileError = sdkError(profileResult);
        if (profileError) throw new Error(errorMessage(profileError));
        const profile = profileResult?.data?.profile;
        // No profile is an answer: this holder has no Zora account.
        if (!profile) return;

        const handle = (profile as { handle?: string }).handle;
        if (!handle || excludeHandles.has(handle)) return;

        const avatarRaw = profile as {
          avatar?: { previewImage?: { medium?: string; small?: string } };
        };
        const avatarUrl =
          avatarRaw.avatar?.previewImage?.medium || avatarRaw.avatar?.previewImage?.small || null;

        candidates.push({
          handle,
          avatarUrl,
          coinBalance: 0, // NFT-discovered, no coin balance known yet
          wallets: [holder.owner.toLowerCase()],
        });
      } catch (err) {
        holes.profilesFailed++;
        holes.firstReason ??= errorMessage(err);
      }
    },
    MAX_CONCURRENT_PROFILE_FETCHES,
  );

  return candidates;
}

async function fetchProfileWallets(
  candidates: CandidateCreator[],
  holes: DiscoveryHoles,
): Promise<CandidateCreator[]> {
  const results = await runWithConcurrency(
    candidates,
    async (candidate) => {
      try {
        const profileResult = await getProfile({ identifier: candidate.handle });
        const profileError = sdkError(profileResult);
        if (profileError) throw new Error(errorMessage(profileError));
        const fullProfile = profileResult?.data?.profile;
        if (!fullProfile) return candidate;

        const wallets: string[] = [];

        if (fullProfile.publicWallet?.walletAddress) {
          wallets.push(fullProfile.publicWallet.walletAddress.toLowerCase());
        }

        const profileWithWallets = fullProfile as ZoraProfileWithWallets;
        const linkedEdges = profileWithWallets.linkedWallets?.edges || [];
        for (const linkedEdge of linkedEdges) {
          const addr = linkedEdge.node?.walletAddress?.toLowerCase();
          if (addr && !wallets.includes(addr)) {
            wallets.push(addr);
          }
        }

        return { ...candidate, wallets };
      } catch (err) {
        // Dropped below for having no wallets — record why, so it is a hole
        // and not a creator who "holds nothing".
        holes.profilesFailed++;
        holes.firstReason ??= errorMessage(err);
        return candidate;
      }
    },
    MAX_CONCURRENT_PROFILE_FETCHES,
  );

  return results.filter((c) => c.wallets.length > 0);
}

type QualifiedCreatorsResult = {
  creators: QualifiedCreator[];
  /** Whether `creators` is the full list or what survived failed reads. */
  discovery: FarcasterSliceState;
};

async function fetchQualifiedCreators(): Promise<QualifiedCreatorsResult> {
  // Keyless, the anonymous Zora quota runs out mid-discovery ("api key over rate limit").
  configureZoraServerSdk();
  const holes: DiscoveryHoles = {
    failedSources: [],
    sourcesAsked: 0,
    balanceReads: 0,
    balanceReadsFailed: 0,
    profilesFailed: 0,
  };

  // Path A: Coin holder discovery (Zora SDK)
  const coinCandidates = await fetchCandidateCreators(holes);

  // Merge & dedup — coin candidates take priority (they have coin balance data)
  const seenHandles = new Set<string>(coinCandidates.map((c) => c.handle));

  // Path B: NFT holder discovery (Builder DAO subgraph)
  const nftCandidates = await fetchNftHolderCandidates(seenHandles, holes);

  const allCandidates = [...coinCandidates, ...nftCandidates];

  // Resolve wallets for all candidates (coin candidates may already have wallets from prior step)
  const candidatesWithWallets = await fetchProfileWallets(allCandidates, holes);

  // Batch check NFT balances across all wallets
  const allWallets = new Set<string>();
  for (const candidate of candidatesWithWallets) {
    for (const wallet of candidate.wallets) {
      allWallets.add(wallet.toLowerCase());
    }
  }

  const nftBalances = await batchCheckNftBalances(Array.from(allWallets), holes);

  // Qualify: NFT ≥ 1 is the only gate
  const qualifiedCreators: QualifiedCreator[] = [];

  for (const candidate of candidatesWithWallets) {
    let totalNfts = 0;
    for (const wallet of candidate.wallets) {
      totalNfts += nftBalances.get(wallet.toLowerCase()) || 0;
    }

    if (totalNfts >= MIN_NFT_BALANCE) {
      qualifiedCreators.push({
        handle: candidate.handle,
        avatarUrl: candidate.avatarUrl,
        coinBalance: candidate.coinBalance,
        nftBalance: totalNfts,
        wallets: candidate.wallets,
      });
    }
  }

  // Path C: Allowlisted creators — bypass NFT gate for known community members
  const qualifiedHandles = new Set(qualifiedCreators.map((c) => c.handle));
  const allowlistMissing = GNARS_CREATOR_ALLOWLIST.filter((h) => !qualifiedHandles.has(h));

  if (allowlistMissing.length > 0) {
    for (const handle of allowlistMissing) {
      qualifiedCreators.push({
        handle,
        avatarUrl: null,
        coinBalance: 0,
        nftBalance: 0,
        wallets: [],
      });
    }
  }

  const discovery = deriveDiscoveryState(holes);
  if (discovery.status !== "ok") {
    console.warn(`[farcaster-tv] Creator discovery ${discovery.status}: ${discovery.reason}`);
  }

  return { creators: qualifiedCreators, discovery };
}

function rankByFollowerCount(matches: FarcasterCreatorMatch[]): FarcasterCreatorMatch[] {
  return [...matches].sort((a, b) => b.profile.followerCount - a.profile.followerCount);
}

/**
 * Turn per-address lookups into one honest verdict about the whole slice.
 *
 * A wallet that resolved to "absent" is an ANSWER — that creator genuinely has
 * no Farcaster account. A wallet that came back "unavailable" is a HOLE, and
 * every creator standing behind it drops out of the results for a reason that
 * has nothing to do with what they hold. Counting the second as if it were the
 * first is what turns a failed read into a confident zero.
 *
 * Pure and exported so the rule is testable without a network, a key, or the
 * rest of the aggregator.
 */
export function deriveFarcasterSliceState(
  lookups: readonly FarcasterLookup[],
): FarcasterSliceState {
  if (lookups.length === 0) return { status: "ok" };

  const unresolved = lookups.filter(
    (l): l is Extract<FarcasterLookup, { status: "unavailable" }> => l.status === "unavailable",
  );
  if (unresolved.length === 0) return { status: "ok" };

  const reason = unresolved[0].reason || "Could not reach Neynar";
  return unresolved.length === lookups.length
    ? { status: "unavailable", reason }
    : { status: "incomplete", reason, unresolvedWallets: unresolved.length };
}

type FarcasterMatchResult = {
  matches: FarcasterCreatorMatch[];
  state: FarcasterSliceState;
};

async function fetchFarcasterMatches(
  creators: QualifiedCreator[],
  useCache = true,
): Promise<FarcasterMatchResult> {
  if (creators.length === 0) return { matches: [], state: { status: "ok" } };

  const wallets = creators.flatMap((creator) => creator.wallets);
  const profilesByAddress = useCache
    ? await fetchFarcasterProfilesByAddress(wallets)
    : await fetchFarcasterProfilesByAddressUncached(wallets);

  const state = deriveFarcasterSliceState(Object.values(profilesByAddress));

  const matches: FarcasterCreatorMatch[] = [];

  for (const creator of creators) {
    const profiles = creator.wallets
      .map((wallet) => lookupProfile(profilesByAddress[wallet.toLowerCase()]))
      .filter((profile): profile is FarcasterProfile => Boolean(profile));

    if (profiles.length === 0) continue;

    const bestProfile = profiles.sort((a, b) => b.followerCount - a.followerCount)[0];
    matches.push({ profile: bestProfile });
  }

  return { matches, state };
}

function parseUsd(value: string | null | undefined): number {
  if (!value) return 0;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : 0;
}

function isGnarsRelatedToken({
  address,
}: {
  address?: string | null;
  name?: string | null;
  symbol?: string | null;
}): boolean {
  return Boolean(address && address.toLowerCase() === GNARS_COIN_ADDRESS.toLowerCase());
}

function selectTopFarcasterCoins(balances: FarcasterTokenBalance[]): FarcasterTokenBalance[] {
  const filtered = balances.filter(
    (balance) =>
      balance.address &&
      balance.balance !== "0" &&
      isGnarsRelatedToken({
        address: balance.address,
        name: balance.name,
        symbol: balance.symbol,
      }),
  );
  const sorted = [...filtered].sort((a, b) => parseUsd(b.balanceUsd) - parseUsd(a.balanceUsd));
  return sorted.slice(0, MAX_FARCASTER_HOLDINGS_PER_USER);
}

function selectTopFarcasterNFTs(nfts: FarcasterNftHolding[]): FarcasterNftHolding[] {
  const filtered = nfts.filter((nft) => {
    if (!nft.imageUrl) return false;
    if (!nft.chain) return true;
    return nft.chain.toLowerCase().includes("base") || nft.chain === "8453";
  });
  return filtered.slice(0, MAX_FARCASTER_HOLDINGS_PER_USER);
}

function extractVideoUrl(coin: CoinNode): string | undefined {
  const media = coin.mediaContent || coin.media;
  if (!media) return undefined;

  const mimeType = media.mimeType?.toLowerCase() || "";
  if (mimeType.startsWith("video/")) {
    return media.originalUri || media.animationUrl || media.videoUrl;
  }

  const uri = media.originalUri || media.animationUrl || media.videoUrl;
  if (uri) {
    const lower = uri.toLowerCase();
    if (
      lower.includes(".mp4") ||
      lower.includes(".webm") ||
      lower.includes(".mov") ||
      lower.includes("video")
    ) {
      return uri;
    }
  }

  return undefined;
}

function extractImageUrl(coin: CoinNode): string | undefined {
  const media = coin.mediaContent || coin.media;
  if (!media) return undefined;

  const preview = media.previewImage;
  if (preview) {
    if (typeof preview === "string") return preview;
    return preview.medium || preview.small || preview.url;
  }

  return media.image;
}

function mapCoinToTVItem(coin: CoinNode, creatorHandle: string): TVItemData | null {
  const videoUrl = extractVideoUrl(coin);
  const imageUrl = extractImageUrl(coin);

  if (!videoUrl && !imageUrl) return null;

  const address = coin.address || coin.contract;
  if (!address) return null;

  return {
    id: address,
    title: coin.displayName || coin.name || "Untitled",
    creator: creatorHandle,
    creatorName: coin.creatorProfile?.handle,
    creatorAvatar:
      coin.creatorProfile?.avatar?.previewImage?.medium ||
      coin.creatorProfile?.avatar?.previewImage?.small,
    symbol: coin.symbol,
    imageUrl,
    videoUrl,
    coinAddress: address,
    marketCap: coin.marketCap,
    uniqueHolders: coin.uniqueHolders,
    poolCurrencyTokenAddress: coin.poolCurrencyToken?.address,
    createdAt: coin.createdAt,
  };
}

function mapFarcasterCoinToTVItem(coin: CoinNode, profile: FarcasterProfile): TVItemData | null {
  const baseItem = mapCoinToTVItem(coin, profile.username);
  if (!baseItem) return null;

  return {
    ...baseItem,
    title: `${coin.displayName || coin.name || "Coin"} held by @${profile.username}`,
    creator: profile.username,
    creatorName: profile.displayName || profile.username,
    creatorAvatar: profile.pfpUrl ?? undefined,
    farcasterFid: profile.fid,
    farcasterUsername: profile.username,
    farcasterFollowerCount: profile.followerCount,
    farcasterType: "coin",
    marketCap: baseItem.marketCap,
    uniqueHolders: baseItem.uniqueHolders,
    poolCurrencyTokenAddress: baseItem.poolCurrencyTokenAddress,
  };
}

function mapFarcasterNftToTVItem(
  nft: FarcasterNftHolding,
  profile: FarcasterProfile,
): TVItemData | null {
  if (!nft.imageUrl) return null;

  const titleParts = [nft.name, nft.collectionName].filter(Boolean);
  const titleLabel = titleParts.length ? titleParts.join(" · ") : "NFT";

  return {
    id: `farcaster-nft-${profile.fid}-${nft.contractAddress ?? "unknown"}-${nft.tokenId ?? "0"}`,
    title: `${titleLabel} held by @${profile.username}`,
    creator: profile.username,
    creatorName: profile.displayName || profile.username,
    creatorAvatar: profile.pfpUrl ?? undefined,
    imageUrl: nft.imageUrl ?? undefined,
    createdAt: nft.acquiredAt ?? undefined,
    farcasterFid: profile.fid,
    farcasterUsername: profile.username,
    farcasterFollowerCount: profile.followerCount,
    farcasterType: "nft",
  };
}

async function fetchFarcasterHoldings(
  creators: QualifiedCreator[],
  useCache = true,
): Promise<{
  items: TVItemData[];
  stats: { creators: number; coins: number; nfts: number };
  farcaster: FarcasterSliceState;
}> {
  const { matches, state } = await fetchFarcasterMatches(creators, useCache);
  // Zero matches with a healthy read is a real zero; zero matches because the
  // reads failed is not, and `state` is what tells them apart downstream.
  if (matches.length === 0) {
    return { items: [], stats: { creators: 0, coins: 0, nfts: 0 }, farcaster: state };
  }

  const rankedAll = rankByFollowerCount(matches);
  const ranked = rankedAll.slice(0, MAX_FARCASTER_USERS);
  const farcasterLoadedKeys = new Set<string>();

  const items: TVItemData[] = [];
  let coinCount = 0;
  let nftCount = 0;

  await runWithConcurrency(
    ranked,
    async (match) => {
      const coinsPromise = useCache
        ? fetchFarcasterUserCoins(match.profile.fid)
        : fetchFarcasterUserCoinsUncached(match.profile.fid);
      const nftsPromise = fetchFarcasterUserNFTs(match.profile.fid);
      const [coins, nfts] = await Promise.all([coinsPromise, nftsPromise]);

      const topCoins = selectTopFarcasterCoins(coins);
      const topNfts = selectTopFarcasterNFTs(nfts);

      const coinItems = await runWithConcurrency(
        topCoins,
        async (balance) => {
          const address = balance.address.toLowerCase();
          const key = `${address}:${match.profile.fid}`;
          if (farcasterLoadedKeys.has(key)) return null;

          try {
            const response = await getCoin({
              address: address as `0x${string}`,
              chain: 8453,
            });
            const coin = response?.data?.zora20Token as CoinNode | undefined;
            if (!coin) return null;

            if (
              !isGnarsRelatedToken({
                address,
                name: coin.displayName || coin.name,
                symbol: coin.symbol,
              })
            ) {
              return null;
            }

            const item = mapFarcasterCoinToTVItem(coin, match.profile);
            if (!item) return null;
            farcasterLoadedKeys.add(key);
            return item;
          } catch {
            return null;
          }
        },
        MAX_CONCURRENT_COIN_FETCHES,
      );

      const nftItems = topNfts
        .map((nft) => mapFarcasterNftToTVItem(nft, match.profile))
        .filter((item): item is TVItemData => item !== null);

      for (const item of coinItems) {
        if (item) {
          items.push(item);
          coinCount++;
        }
      }

      for (const item of nftItems) {
        items.push(item);
        nftCount++;
      }
    },
    MAX_CONCURRENT_FARCASTER_FETCHES,
  );

  return {
    items,
    stats: { creators: ranked.length, coins: coinCount, nfts: nftCount },
    farcaster: state,
  };
}

/**
 * Cached qualified creators list — exported so the feed route can start
 * fetchCreatorContent in parallel with Farcaster holdings.
 * Only a complete discovery is stored for 15 minutes (see createResultCache).
 */
const getCachedQualifiedCreators = unstable_cache(
  async (): Promise<TimedResult<QualifiedCreatorsResult>> => {
    const result = { value: await fetchQualifiedCreators(), fetchedAt: Date.now() };
    if (result.value.discovery.status !== "ok") throw new IncompleteResult(result);
    return result;
  },
  ["qualified-creators", FARCASTER_TV_CACHE_KEY],
  { revalidate: CACHE_REVALIDATE_SECONDS, tags: ["farcaster-tv-aggregator"] },
);

const qualifiedCreatorsCache = createResultCache<QualifiedCreatorsResult>({
  okTtlMs: CACHE_REVALIDATE_SECONDS * 1000,
  failureTtlMs: FAILURE_HOLD_SECONDS * 1000,
  isComplete: (result) => result.discovery.status === "ok",
});

async function getQualifiedCreatorsResult(): Promise<QualifiedCreatorsResult> {
  const served = await qualifiedCreatorsCache.get(() =>
    unwrapIncomplete(getCachedQualifiedCreators),
  );
  if (served.staleSince === null) return served.value;
  // The last complete list, not today's: say so, so nothing downstream stores
  // it as a fresh, complete answer.
  return {
    creators: served.value.creators,
    discovery: {
      status: "incomplete",
      reason: `Creator discovery failed; using the last complete list from ${new Date(served.staleSince).toISOString()}`,
      unresolvedWallets: 0,
    },
  };
}

export async function getQualifiedCreators(): Promise<QualifiedCreator[]> {
  return (await getQualifiedCreatorsResult()).creators;
}

const getCachedFarcasterTVPayload = unstable_cache(
  async (): Promise<FarcasterTVPayload> => {
    const payload = await buildFarcasterTVPayload();
    if (payload.farcaster.status !== "ok") throw new IncompleteResult(payload);
    return payload;
  },
  ["farcaster-tv-aggregator", FARCASTER_TV_CACHE_KEY],
  { revalidate: CACHE_REVALIDATE_SECONDS, tags: ["farcaster-tv-aggregator"] },
);

async function buildFarcasterTVPayload(): Promise<FarcasterTVPayload> {
  configureZoraServerSdk();
  const start = Date.now();
  const { creators: qualifiedCreators, discovery } = await getQualifiedCreatorsResult();

  // No `assertNeynarApiKey` gate here any more, on purpose. A function
  // returning a boolean to say whether a read is possible is the two-state
  // shortcut that produced "Not linked" for 1050 people: it checks that the
  // key EXISTS, never that it WORKS, and an expired key sails through it.
  // The read path below already answers "unavailable" (with the reason) when
  // the key is missing, and does so without issuing a request — so the gate
  // bought nothing and cost the distinction.
  const farcasterHoldings = await fetchFarcasterHoldings(qualifiedCreators);

  const durationMs = Date.now() - start;

  return {
    qualifiedCreators,
    items: farcasterHoldings.items,
    stats: farcasterHoldings.stats,
    // A healthy Neynar answer about a creator list that discovery could not
    // build is still a guess about the creators it never found.
    farcaster: mergeSliceStates(discovery, farcasterHoldings.farcaster),
    durationMs,
    fetchedAt: Date.now(),
  };
}

const farcasterTvCache = createResultCache<FarcasterTVPayload>({
  okTtlMs: CACHE_REVALIDATE_SECONDS * 1000,
  failureTtlMs: FAILURE_HOLD_SECONDS * 1000,
  isComplete: (payload) => payload.farcaster.status === "ok",
});

/**
 * getFarcasterTVData()
 *
 * Caching strategy:
 * - React.cache() dedupes within a single request (server-cache-react).
 * - In-memory result cache across warm invocations (createResultCache).
 * - unstable_cache provides cross-request caching with a 15-minute revalidation window.
 * Only a complete result is kept for 15 minutes. A failed one holds back
 * retries for 60 s, and meanwhile the last complete result is served with
 * `stale` set, or the failed result itself (with its verdict) when there is none.
 */
export const getFarcasterTVData = reactCache(async (): Promise<FarcasterTVData> => {
  const served = await farcasterTvCache.get(async () => {
    const payload = await unwrapIncomplete(getCachedFarcasterTVPayload);
    return { value: payload, fetchedAt: payload.fetchedAt };
  });
  return {
    ...served.value,
    cache: { source: served.source === "memory" ? "memory" : "next" },
    stale: served.staleSince === null ? null : { since: served.staleSince },
  };
});
