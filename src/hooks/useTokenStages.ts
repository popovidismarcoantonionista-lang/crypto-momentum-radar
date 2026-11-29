import { useEffect, useState } from "react";

export type StageToken = {
  id: string;
  symbol: string;
  name: string;
  network: string;
  url: string;
  price: number;
  liquidity: number;
  vol24h: number;
  ch1h: number;
  ch24h: number;
  ageHours: number;
};
export type Stages = { born: StageToken[]; growing: StageToken[]; consolidated: StageToken[] };

type Pool = {
  id: string;
  attributes: {
    address: string;
    name: string;
    base_token_price_usd: string;
    reserve_in_usd: string;
    pool_created_at: string;
    price_change_percentage: { h1?: string; h24?: string };
    volume_usd: { h24?: string };
  };
  relationships: { network?: { data: { id: string } } };
};

const API = "https://api.geckoterminal.com/api/v2";

function toToken(p: Pool, now: number): StageToken | null {
  const a = p.attributes;
  const price = Number(a.base_token_price_usd);
  if (!Number.isFinite(price) || price <= 0) return null;
  const network = p.relationships.network?.data.id ?? p.id.split("_")[0] ?? "";
  return {
    id: p.id,
    symbol: a.name.split(" / ")[0] ?? a.name,
    name: a.name,
    network,
    url: `https://www.geckoterminal.com/${network}/pools/${a.address}`,
    price,
    liquidity: Number(a.reserve_in_usd) || 0,
    vol24h: Number(a.volume_usd.h24 ?? 0),
    ch1h: Number(a.price_change_percentage.h1 ?? 0),
    ch24h: Number(a.price_change_percentage.h24 ?? 0),
    ageHours: (now - Date.parse(a.pool_created_at)) / 3_600_000,
  };
}

async function get(path: string): Promise<Pool[]> {
  const r = await fetch(`${API}/${path}`, { signal: AbortSignal.timeout(12_000) });
  if (!r.ok) throw new Error(`GeckoTerminal indisponível (${r.status})`);
  return ((await r.json()) as { data: Pool[] }).data ?? [];
}

/** Classifica tokens: recém-nascidos (<6h), em crescimento (6h–14d) e consolidados (>14d, liquidez alta). */
export function classifyStages(list: StageToken[]): Stages {
  const uniq = [...new Map(list.map((t) => [t.id, t])).values()];
  return {
    born: uniq.filter((t) => t.ageHours < 6).sort((a, b) => a.ageHours - b.ageHours).slice(0, 25),
    growing: uniq
      .filter((t) => t.ageHours >= 6 && t.ageHours < 336 && t.ch24h > 0)
      .sort((a, b) => b.ch24h - a.ch24h)
      .slice(0, 25),
    consolidated: uniq
      .filter((t) => t.ageHours >= 336 && t.liquidity >= 1_000_000)
      .sort((a, b) => b.vol24h - a.vol24h)
      .slice(0, 25),
  };
}

export function useTokenStages() {
  const [stages, setStages] = useState<Stages>({ born: [], growing: [], consolidated: [] });
  const [error, setError] = useState("");
  const [updatedAt, setUpdatedAt] = useState(0);
  useEffect(() => {
    let active = true;
    const load = async () => {
      const results = await Promise.allSettled([
        get("networks/new_pools?page=1"),
        get("networks/trending_pools?duration=24h&page=1"),
        get("networks/solana/pools?sort=h24_volume_usd_desc&page=1"),
        get("networks/eth/pools?sort=h24_volume_usd_desc&page=1"),
        get("networks/base/pools?sort=h24_volume_usd_desc&page=1"),
      ]);
      if (!active) return;
      const now = Date.now();
      const pools = results.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
      if (!pools.length) {
        setError("Não foi possível carregar tokens agora.");
        return;
      }
      setStages(classifyStages(pools.map((p) => toToken(p, now)).filter((t): t is StageToken => !!t)));
      setError("");
      setUpdatedAt(now);
    };
    void load();
    const timer = setInterval(() => void load(), 60_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, []);
  return { stages, error, updatedAt };
}
