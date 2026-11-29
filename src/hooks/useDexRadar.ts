import { useEffect, useRef, useState } from "react";
import type { DexPair } from "@/lib/indicators";
import type { DexSample, TokenIdentity } from "@/lib/leadlag";
import { onchainSafety, type RugReport } from "@/lib/growth";
import { getLatestDexPairs } from "@/lib/dexscreener.functions";
export function useDexRadar(enabled: boolean, tracked: string | null, minLiquidity = 10_000) {
  const pairs = useRef<DexPair[]>([]);
  const history = useRef<Record<string, number[]>>({});
  const samples = useRef<Record<string, DexSample[]>>({});
  const identities = useRef<Record<string, TokenIdentity>>({});
  const reports = useRef<Record<string, { time: number; report: RugReport }>>({});
  const safety = useRef<Record<string, { ok: boolean; reason: string }>>({});
  const [version, setVersion] = useState(0);
  const [lastUpdate, setLastUpdate] = useState(0);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!enabled) return;
    let active = true,
      loading = false;
    const load = async () => {
      if (loading) return;
      loading = true;
      try {
        const next = await getLatestDexPairs();
        const now = Date.now();
        for (const pair of next) {
          identities.current[pair.id] = {
            chain: pair.chain,
            address: pair.tokenAddress ?? pair.address,
          };
        }
        // RugCheck only verifies Solana tokens; unknown chains stay visible but fail closed.
        const eligible = next
          .filter(
            (pair) =>
              pair.chain === "solana" && pair.liquidity >= minLiquidity && pair.vol5m > 1000,
          )
          .slice(0, 8);
        await Promise.all(
          eligible.map(async (pair) => {
            const mint = identities.current[pair.id]?.address;
            if (!mint) return;
            const cached = reports.current[mint];
            if (cached && now - cached.time < 120_000) return;
            try {
              const summary = await fetch(
                `https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(mint)}/report/summary`,
                { signal: AbortSignal.timeout(10_000) },
              );
              if (!summary.ok) throw new Error("RugCheck indisponível");
              const summaryReport = (await summary.json()) as RugReport;
              const full = summaryReport.token
                ? summaryReport
                : await (async () => {
                    const response = await fetch(
                      `https://api.rugcheck.xyz/v1/tokens/${encodeURIComponent(mint)}/report`,
                      { signal: AbortSignal.timeout(10_000) },
                    );
                    if (!response.ok) throw new Error("RugCheck indisponível");
                    return (await response.json()) as RugReport;
                  })();
              reports.current[mint] = {
                time: Date.now(),
                report: { ...full, risks: summaryReport.risks ?? full.risks ?? [] },
              };
            } catch {
              delete reports.current[mint];
            }
          }),
        );
        if (!active) return;
        for (const pair of next) {
          const mint = identities.current[pair.id]?.address;
          const cached = mint ? reports.current[mint] : undefined;
          safety.current[pair.id] =
            pair.chain === "solana"
              ? onchainSafety(
                  pair.liquidity,
                  pair.vol5m,
                  minLiquidity,
                  cached && Date.now() - cached.time <= 120_000 ? cached.report : undefined,
                )
              : { ok: false, reason: "Rede sem verificação de segurança disponível" };
          const h = (history.current[pair.id] ??= []);
          h.push(pair.price);
          if (h.length > 120) h.shift();
          const s = (samples.current[pair.id] ??= []);
          s.push({ time: Date.now(), price: pair.price, volume5m: pair.vol5m });
          if (s.length > 120) s.shift();
        }
        pairs.current = next.sort((a, b) => b.createdAt - a.createdAt).slice(0, 40);
        setLastUpdate(Date.now());
        setError("");
        setVersion((v) => v + 1);
      } catch (cause) {
        if (active) {
          setError(cause instanceof Error ? cause.message : "DEX Screener indisponível");
          setVersion((v) => v + 1);
        }
      } finally {
        loading = false;
      }
    };
    void load();
    const timer = setInterval(() => void load(), 30_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [enabled, minLiquidity, tracked]);
  return { pairs, history, samples, identities, safety, version, lastUpdate, error };
}
