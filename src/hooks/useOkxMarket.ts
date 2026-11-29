import { useEffect, useRef, useState } from "react";
import type { Kline, Level } from "@/lib/indicators";

export const CORE_MEMES = [
  "PEPEUSDT",
  "WIFUSDT",
  "BONKUSDT",
  "FLOKIUSDT",
  "PNUTUSDT",
  "NEIROUSDT",
  "SUIUSDT",
  "DOGEUSDT",
];
export type SymState = {
  klines: Kline[];
  bids: Level[];
  asks: Level[];
  price: number;
  change24: number;
};
const REST = "https://www.okx.com";

function toInstId(symbol: string) {
  return symbol.endsWith("USDT") ? `${symbol.slice(0, -4)}-USDT` : symbol;
}
function fromInstId(instId: string) {
  return instId.replace("-", "");
}

export function useOkxMarket() {
  const market = useRef<Record<string, SymState>>({});
  const brl = useRef(5.3);
  const [symbols, setSymbols] = useState<string[]>(CORE_MEMES);
  const [connected, setConnected] = useState(false);

  // Dynamic scanner: top USDT gainers with volume
  useEffect(() => {
    const load = async () => {
      try {
        const r = await fetch(`${REST}/api/v5/market/tickers?instType=SPOT`);
        const json = (await r.json()) as {
          data?: Array<{
            instId: string;
            last: string;
            open24h: string;
            volCcy24h: string;
          }>;
        };
        const all = (json.data ?? []).filter((t) => t.instId.endsWith("-USDT"));
        const avail = new Set(all.map((t) => fromInstId(t.instId)));
        const top = all
          .filter((t) => {
            const sym = fromInstId(t.instId);
            return (
              !/(UP|DOWN|BULL|BEAR)USDT$/.test(sym) &&
              !/^(USDC|FDUSD|TUSD|BUSD|DAI|EUR)/.test(sym) &&
              +t.volCcy24h > 5_000_000
            );
          })
          .sort((a, b) => {
            const ca = +a.open24h > 0 ? (+a.last - +a.open24h) / +a.open24h : 0;
            const cb = +b.open24h > 0 ? (+b.last - +b.open24h) / +b.open24h : 0;
            return cb - ca;
          })
          .slice(0, 4)
          .map((t) => fromInstId(t.instId));
        setSymbols([...new Set([...CORE_MEMES.filter((s) => avail.has(s)), ...top])]);
        const b = all.find((t) => t.instId === "USDT-BRL");
        if (b?.last) brl.current = +b.last;
      } catch {
        /* keep defaults */
      }
    };
    load();
    const id = setInterval(load, 5 * 60_000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    let closed = false;

    symbols.forEach(async (s) => {
      if (market.current[s]?.klines.length) return;
      try {
        const instId = toInstId(s);
        const r = await fetch(`${REST}/api/v5/market/candles?instId=${instId}&bar=1m&limit=60`);
        const json = (await r.json()) as { data?: string[][] };
        const rows = (json.data ?? []).slice().reverse();
        const klines = rows.map((k) => ({
          t: +k[0]!,
          o: +k[1]!,
          h: +k[2]!,
          l: +k[3]!,
          c: +k[4]!,
          v: +k[5]!,
        }));
        market.current[s] = {
          ...(market.current[s] ?? { bids: [], asks: [], change24: 0 }),
          klines,
          price: klines.at(-1)?.c ?? 0,
        };
      } catch {
        /* ignore */
      }
    });

    let wsPublic: WebSocket | null = null;
    let wsBusiness: WebSocket | null = null;
    const handleMessage = (ev: MessageEvent) => {
      const msg = JSON.parse(ev.data) as {
        arg?: { channel?: string; instId?: string };
        data?: Array<Record<string, unknown>>;
      };
      if (!msg.arg?.channel || !msg.data?.length) return;
      const channel = msg.arg.channel;
      const instId = msg.arg.instId ?? "";
      const sym = fromInstId(instId);
      if (sym === "USDTBRL") {
        const t = msg.data[0] as { last?: string };
        if (t.last) brl.current = +t.last;
        return;
      }
      const st: SymState = (market.current[sym] ??= {
        klines: [],
        bids: [],
        asks: [],
        price: 0,
        change24: 0,
      });
      if (channel === "candle1m") {
        const k = msg.data[0] as unknown as string[];
        const kl = { t: +k[0]!, o: +k[1]!, h: +k[2]!, l: +k[3]!, c: +k[4]!, v: +k[5]! };
        const last = st.klines.at(-1);
        if (last && last.t === kl.t) st.klines[st.klines.length - 1] = kl as Kline;
        else {
          st.klines.push(kl);
          if (st.klines.length > 120) st.klines.shift();
        }
        st.price = kl.c;
      } else if (channel === "books5") {
        const book = msg.data[0] as { bids?: string[][]; asks?: string[][] };
        st.bids = (book.bids ?? []).map((x) => [+x[0]!, +x[1]!]);
        st.asks = (book.asks ?? []).map((x) => [+x[0]!, +x[1]!]);
      } else if (channel === "tickers") {
        const t = msg.data[0] as { last?: string; open24h?: string };
        const last = +(t.last ?? 0);
        const open = +(t.open24h ?? 0);
        if (last) st.price = last;
        if (open > 0) st.change24 = ((last - open) / open) * 100;
      }
    };

    const connectPublic = () => {
      wsPublic = new WebSocket("wss://ws.okx.com:8443/ws/v5/public");
      wsPublic.onopen = () => {
        setConnected(true);
        const args = symbols.flatMap((s) => {
          const instId = toInstId(s);
          return [
            { channel: "books5", instId },
            { channel: "tickers", instId },
          ];
        });
        args.push({ channel: "tickers", instId: "USDT-BRL" });
        wsPublic?.send(JSON.stringify({ op: "subscribe", args }));
      };
      wsPublic.onclose = () => {
        setConnected(false);
        if (!closed) setTimeout(connectPublic, 3000);
      };
      wsPublic.onmessage = handleMessage;
    };

    const connectBusiness = () => {
      wsBusiness = new WebSocket("wss://ws.okx.com:8443/ws/v5/business");
      wsBusiness.onopen = () => {
        const args = symbols.map((s) => ({ channel: "candle1m", instId: toInstId(s) }));
        wsBusiness?.send(JSON.stringify({ op: "subscribe", args }));
      };
      wsBusiness.onclose = () => {
        if (!closed) setTimeout(connectBusiness, 3000);
      };
      wsBusiness.onmessage = handleMessage;
    };

    connectPublic();
    connectBusiness();
    return () => {
      closed = true;
      wsPublic?.close();
      wsBusiness?.close();
    };
  }, [symbols]);

  return { market, brl, symbols, connected };
}
