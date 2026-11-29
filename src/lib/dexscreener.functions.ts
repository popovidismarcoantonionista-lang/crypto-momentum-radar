import { createServerFn } from "@tanstack/react-start";
import type { DexPair } from "@/lib/indicators";

type TokenProfile = { chainId?: string; tokenAddress?: string };
type TokenBoost = TokenProfile;
type DexPairResponse = {
  chainId?: string;
  url?: string;
  pairAddress?: string;
  baseToken?: { address?: string; name?: string; symbol?: string };
  priceUsd?: string;
  txns?: Record<string, { buys?: number; sells?: number }>;
  volume?: Record<string, number>;
  priceChange?: Record<string, number>;
  liquidity?: { usd?: number };
  pairCreatedAt?: number;
};

async function getJson<T>(url: string): Promise<T> {
  const response = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(7_000),
  });
  if (!response.ok) throw new Error(`DEX Screener respondeu HTTP ${response.status}`);
  return response.json() as Promise<T>;
}

export const getLatestDexPairs = createServerFn({ method: "GET" }).handler(async () => {
  const feeds = await Promise.allSettled([
    getJson<TokenProfile[]>("https://api.dexscreener.com/token-profiles/latest/v1"),
    getJson<TokenBoost[]>("https://api.dexscreener.com/token-boosts/latest/v1"),
  ]);
  const [profilesResult, boostsResult] = feeds;
  if (profilesResult.status === "rejected" && boostsResult.status === "rejected")
    throw new Error("DEX Screener indisponível no momento");
  const profiles = profilesResult.status === "fulfilled" ? profilesResult.value : [];
  const boosts = boostsResult.status === "fulfilled" ? boostsResult.value : [];
  const tokens = [...profiles, ...boosts]
    .filter((profile) => profile.chainId && profile.tokenAddress)
    .filter(
      (profile, index, all) =>
        all.findIndex(
          (candidate) =>
            candidate.chainId === profile.chainId &&
            candidate.tokenAddress?.toLowerCase() === profile.tokenAddress?.toLowerCase(),
        ) === index,
    )
    .slice(0, 12);
  const pairs: DexPair[] = [];
  let cursor = 0;

  const workers = Array.from({ length: Math.min(6, tokens.length) }, async () => {
    while (cursor < tokens.length) {
      const profile = tokens[cursor++];
      if (!profile?.chainId || !profile.tokenAddress) continue;
      try {
        const result = await getJson<DexPairResponse[]>(
          `https://api.dexscreener.com/token-pairs/v1/${encodeURIComponent(profile.chainId)}/${encodeURIComponent(profile.tokenAddress)}`,
        );
        const matchingPairs = result.filter(
          (pair) => pair.baseToken?.address?.toLowerCase() === profile.tokenAddress!.toLowerCase(),
        );
        const pair = matchingPairs.sort(
          (a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0),
        )[0];
        const price = Number(pair?.priceUsd);
        if (!pair?.pairAddress || !pair.baseToken?.symbol || !Number.isFinite(price) || price <= 0)
          continue;
        const tx5m = pair.txns?.["m5"];
        const tx1h = pair.txns?.["h1"];
        pairs.push({
          id: `${profile.chainId}:${pair.pairAddress}`,
          address: pair.pairAddress,
          tokenAddress: profile.tokenAddress,
          chain: profile.chainId,
          symbol: pair.baseToken.symbol,
          name: pair.baseToken.name ?? pair.baseToken.symbol,
          url: pair.url ?? `https://dexscreener.com/${profile.chainId}/${pair.pairAddress}`,
          price,
          liquidity: Number(pair.liquidity?.usd ?? 0),
          vol5m: Number(pair.volume?.["m5"] ?? 0),
          vol1h: Number(pair.volume?.["h1"] ?? 0),
          ch5m: Number(pair.priceChange?.["m5"] ?? 0),
          ch1h: Number(pair.priceChange?.["h1"] ?? 0),
          buys5m: Number(tx5m?.buys ?? 0),
          sells5m: Number(tx5m?.sells ?? 0),
          buys1h: Number(tx1h?.buys ?? 0),
          sells1h: Number(tx1h?.sells ?? 0),
          createdAt: Number(pair.pairCreatedAt ?? Date.now()),
        });
      } catch {
        // A profile may not have an indexed pair yet; keep processing the rest.
      }
    }
  });

  await Promise.all(workers);
  return pairs.sort((a, b) => b.createdAt - a.createdAt).slice(0, 24);
});
