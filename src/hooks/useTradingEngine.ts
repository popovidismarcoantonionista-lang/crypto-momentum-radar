import { useCallback, useEffect, useRef, useState } from "react";
import { useGateMarket } from "./useGateMarket";
import { useGateEvents } from "./useGateEvents";
import { useDexRadar } from "./useDexRadar";
import { getGateBookSnapshot, getGateOrder, placeGateOrder } from "@/lib/gateio.functions";
import { getMexcOrder, placeMexcOrder } from "@/lib/mexc.functions";
import { getOkxOrder, placeOkxOrder, type OkxCredentials } from "@/lib/okx.functions";
import type { GateCredentials, GateOrder } from "@/lib/gateio";
import { scoreDex, type Kline, type Reason } from "@/lib/indicators";
import {
  COOLDOWN_MS,
  DEFAULT_JEV_SETTINGS,
  cooldownRemaining,
  evaluateJevExit,
  jevLevels,
  scoreJev,
  type JevSettings,
} from "@/lib/jev";
import {
  afterLatency,
  buyPaper,
  sellPaper,
  paperPnl,
  prefilter,
  spreadOf,
  rewardCheck,
  nextLosses,
  haltReason,
  performance,
  type BlockStatus,
  type ExecutionRecord,
  type Check,
  MAX_BOOK_AGE_MS,
} from "@/lib/paper";
import { leadLag } from "@/lib/leadlag";
import { growthExit, proportionalHand } from "@/lib/growth";
import { useFiscalMonitor } from "@/hooks/useFiscalMonitor";

export type Settings = JevSettings & {
  real: boolean;
  lock: string;
  exchange: "GATE" | "MEXC" | "OKX";
};
export type Position = {
  id: string;
  label: string;
  source: "GATE";
  entry: number;
  tp: number;
  sl: number;
  peak: number;
  trailed: boolean;
  target1Done?: boolean;
  realizedPnl?: number;
  peakProfitPct?: number;
  sizeUsdt: number;
  quantity: number;
  entryFee: number;
  score: number;
  reasons: Reason[];
  openedAt: number;
  real: boolean;
  orderId?: string;
  pendingExit?: string;
};
export type Trade = ExecutionRecord;
export type Candidate = {
  id: string;
  label: string;
  source: "GATE" | "DEX";
  price: number;
  change: number;
  score: number;
  reasons: Reason[];
  safe: boolean;
  safeReason?: string | undefined;
  extra?: string;
  quoteVolume?: number;
  spread?: number | null;
  leadBonus?: number;
  leadAge?: number;
  blockedStatus?: BlockStatus;
  blockReason?: string;
};
export type Log = {
  t: number;
  kind: "scan" | "filter" | "buy" | "sell" | "warn" | "info";
  msg: string;
};
type Ledger = {
  cash: number;
  day: string;
  dayStart: number;
  dayPnl: number;
  losses: number;
  halt: "meta" | "stop" | "perdas" | null;
  cooldownUntil: number;
  positions: Position[];
  records: ExecutionRecord[];
  equity: number[];
  maxEquity: number;
  maxDrawdown: number;
};
type Store = {
  schema: 4;
  settings: Settings;
  paper: Ledger;
  live: Ledger;
  legacy: ExecutionRecord[];
  legacyPosition: boolean;
};
const KEY = "ia-jev-trading-v4";
const OLD_KEY = "ia-jev-trading-v3";
const OLD_KEY_V2 = "ia-jev-trading-v2";
const today = () =>
  new Intl.DateTimeFormat("sv-SE", { timeZone: "America/Sao_Paulo" }).format(new Date());
const freshLedger = (cash: number): Ledger => ({
  cash,
  day: today(),
  dayStart: cash,
  dayPnl: 0,
  losses: 0,
  halt: null,
  cooldownUntil: 0,
  positions: [],
  records: [],
  equity: [cash],
  maxEquity: cash,
  maxDrawdown: 0,
});
const fresh = (): Store => ({
  schema: 4,
  settings: {
    ...DEFAULT_JEV_SETTINGS,
    weights: { ...DEFAULT_JEV_SETTINGS.weights },
    real: false,
    lock: "AUTO",
    exchange: "GATE",
  },
  paper: freshLedger(17),
  live: freshLedger(0),
  legacy: [],
  legacyPosition: false,
});

export function useTradingEngine(
  credentials: GateCredentials | null,
  mexcCredentials: GateCredentials | null = null,
  okxCredentials: OkxCredentials | null = null,
) {
  const store = useRef<Store>(fresh());
  const [, setTick] = useState(0);
  const [running, setRunning] = useState(false);
  const runningRef = useRef(false);
  const [logs, setLogs] = useState<Log[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [order, setOrder] = useState<GateOrder | null>(null);
  const busy = useRef(false);
  const gateKeys = useRef(credentials);
  const mexcKeys = useRef(mexcCredentials);
  const okxKeys = useRef(okxCredentials);
  gateKeys.current = credentials;
  mexcKeys.current = mexcCredentials;
  okxKeys.current = okxCredentials;
  const activeKeys = () =>
    store.current.settings.exchange === "OKX"
      ? okxKeys.current
      : store.current.settings.exchange === "MEXC"
        ? mexcKeys.current
        : gateKeys.current;
  const exchangeLabel = (exchange: Settings["exchange"]) =>
    exchange === "OKX" ? "OKX" : exchange === "MEXC" ? "MEXC" : "Gate.io";
  const lastScan = useRef("");
  const blocked = useRef(new Map<string, string>());
  const gate = useGateMarket(5);
  const events = useGateEvents(gate.market, true);
  const dex = useDexRadar(true, null, store.current.settings.dexMinLiquidity);
  const fiscal = useFiscalMonitor(store.current.settings.real ? "REAL" : "PAPER");
  const fiscalRef = useRef(fiscal);
  fiscalRef.current = fiscal;
  const log = useCallback(
    (kind: Log["kind"], msg: string) =>
      setLogs((list) => [...list.slice(-199), { t: Date.now(), kind, msg }]),
    [],
  );
  const save = useCallback(() => {
    try {
      localStorage.setItem(KEY, JSON.stringify(store.current));
    } catch {
      /* storage unavailable */
    }
    setTick((v) => v + 1);
  }, []);
  const setRun = useCallback((value: boolean) => {
    runningRef.current = value;
    setRunning(value);
  }, []);
  useEffect(() => {
    type RawLedger = Partial<Ledger> & { position?: Position | null };
    type RawStore = Partial<Store> & {
      schema?: number;
      paper?: RawLedger;
      live?: RawLedger;
      settings?: Partial<Settings>;
    };
    const migrateLedger = (l: RawLedger | undefined | null): Ledger => {
      const positions = Array.isArray(l?.positions) ? l.positions : l?.position ? [l.position] : [];
      return {
        ...freshLedger(typeof l?.cash === "number" ? l.cash : 17),
        ...l,
        positions,
        records: Array.isArray(l?.records) ? l.records : [],
        equity: Array.isArray(l?.equity) ? l.equity : [typeof l?.cash === "number" ? l.cash : 17],
      };
    };
    try {
      const raw = localStorage.getItem(KEY);
      const oldRaw = !raw ? localStorage.getItem(OLD_KEY) : null;
      const parsed = raw
        ? (JSON.parse(raw) as RawStore)
        : oldRaw
          ? (JSON.parse(oldRaw) as RawStore)
          : null;
      if (parsed && (parsed.schema === 4 || parsed.schema === 3) && parsed.paper && parsed.live) {
        store.current = {
          ...fresh(),
          ...parsed,
          schema: 4,
          settings: {
            ...fresh().settings,
            ...parsed.settings,
            handMode: "percent",
            exchange:
              parsed.settings?.exchange === "OKX"
                ? "OKX"
                : parsed.settings?.exchange === "MEXC"
                  ? "MEXC"
                  : "GATE",
            weights: { ...DEFAULT_JEV_SETTINGS.weights, ...parsed.settings?.weights },
          },
          paper: migrateLedger(parsed.paper),
          live: migrateLedger(parsed.live),
          legacy: Array.isArray(parsed.legacy) ? parsed.legacy : [],
          legacyPosition: Boolean(parsed.legacyPosition),
        };
      } else if (!raw && !oldRaw) {
        const v2 = localStorage.getItem(OLD_KEY_V2);
        if (v2) {
          const p2 = JSON.parse(v2) as {
            settings?: Partial<Settings>;
            paperBalance?: number;
            position?: { realQty?: string };
            trades?: {
              time: number;
              pair: string;
              entry: number;
              exit: number;
              fee: number;
              pnl: number;
              score: number;
              reason: string;
            }[];
          };
          store.current.settings = {
            ...fresh().settings,
            ...p2.settings,
            handMode: "percent",
            real: false,
            intervalSeconds: 5,
            weights: { ...DEFAULT_JEV_SETTINGS.weights, ...p2.settings?.weights },
          };
          store.current.paper = freshLedger(p2.paperBalance ?? 17);
          store.current.legacyPosition = Boolean(p2.position);
          store.current.legacy = (p2.trades ?? []).map((t, i) => ({
            ...t,
            id: `legacy-${t.time}-${i}`,
            status: "Executada",
            mode: "LEGADO",
            reasons: [],
          }));
          log(
            "warn",
            "[MIGRAÇÃO] Histórico anterior separado das métricas. Posição antiga, se existente, exige conferência; nenhuma liquidação fictícia será registrada.",
          );
        }
      }
    } catch {
      log("warn", "Dados locais inválidos; configurações padrão carregadas.");
    }
    log(
      "info",
      "IA Jev: paper por ask/bid, taxa 0,10% por lado. Múltiplas posições simultâneas habilitadas.",
    );
    save();
  }, [log, save]);

  const recordBlock = useCallback(
    (
      ledger: Ledger,
      pair: string,
      check: Extract<Check, { ok: false }>,
      score = 0,
      reasons: Reason[] = [],
    ) => {
      const key = `${store.current.settings.real}-${pair}`;
      if (blocked.current.get(key) === check.reason) return;
      blocked.current.set(key, check.reason);
      ledger.records = [
        {
          id: crypto.randomUUID(),
          time: Date.now(),
          pair,
          status: check.status,
          mode: store.current.settings.real ? "REAL" : "PAPER",
          score,
          reasons,
          reason: check.reason,
        },
        ...ledger.records,
      ];
      log("filter", `[FILTRO] ${pair}: ${check.reason}`);
      save();
    },
    [log, save],
  );

  const applyHalt = useCallback(
    (ledger: Ledger) => {
      ledger.halt = haltReason(
        ledger.dayPnl,
        ledger.dayStart,
        store.current.settings.dailyGoalPct,
        store.current.settings.dailyStopPct,
        ledger.losses,
      );
      if (ledger.halt) {
        setRun(false);
        log(
          "warn",
          `[KILL SWITCH] ${ledger.halt === "meta" ? "Meta diária atingida" : ledger.halt === "stop" ? "Stop diário atingido" : "3 perdas consecutivas"}. Novas entradas bloqueadas.`,
        );
      }
    },
    [log, setRun],
  );

  const refreshBook = useCallback(
    async (symbol: string) => {
      const snapshot = await getGateBookSnapshot({ data: symbol });
      const receivedAt = Date.now();
      const previous = gate.market.current[symbol];
      if (!snapshot.bids.length || !snapshot.asks.length)
        throw new Error("Par sem livro atualizado no scanner; operação mantida sem execução.");
      const updated = {
        symbol,
        price: previous?.price ?? snapshot.bids[0]?.[0] ?? 0,
        change24: previous?.change24 ?? 0,
        quoteVolume: previous?.quoteVolume ?? 0,
        klines: previous?.klines ?? [],
        bids: snapshot.bids,
        asks: snapshot.asks,
        bookTime: receivedAt,
        ...(snapshot.rules
          ? { rules: { ...snapshot.rules, fetchedAt: receivedAt } }
          : previous?.rules
            ? { rules: previous.rules }
            : {}),
        ...(previous?.identity ? { identity: previous.identity } : {}),
      };
      gate.market.current[symbol] = updated;
      return updated;
    },
    [gate.market],
  );

  const closePosition = useCallback(
    async (positionId: string, reason: string, half = false) => {
      const settings = store.current.settings;
      const ledger = settings.real ? store.current.live : store.current.paper;
      const position = ledger.positions.find((p) => p.id === positionId);
      if (!position || busy.current) return;
      busy.current = true;
      try {
        if (half && position.target1Done) return;
        if (!half) position.pendingExit = reason;
        const book = await afterLatency(position.real ? 0 : settings.latencyMs, () =>
          refreshBook(position.id),
        );
        if (half && (book.bids[0]?.[0] ?? 0) < position.entry * (1 + settings.target1Pct / 100))
          return;
        const requestedQty = position.quantity * (half ? 0.5 : 1);
        const result = sellPaper(book, book.rules, requestedQty, Date.now());
        if (!result.ok) {
          recordBlock(ledger, position.id, result, position.score, position.reasons);
          return;
        }
        let fill = result.fill;
        if (position.real) {
          const response =
            settings.exchange === "OKX"
              ? okxKeys.current
                ? await placeOkxOrder({
                    data: {
                      credentials: okxKeys.current,
                      symbol: position.id,
                      side: "sell",
                      amount: fill.quantity,
                    },
                  })
                : null
              : settings.exchange === "MEXC"
                ? mexcKeys.current
                  ? await placeMexcOrder({
                      data: {
                        credentials: mexcKeys.current,
                        symbol: position.id,
                        side: "sell",
                        amount: fill.quantity,
                      },
                    })
                  : null
                : gateKeys.current
                  ? await placeGateOrder({
                      data: {
                        credentials: gateKeys.current,
                        symbol: position.id,
                        side: "sell",
                        amount: fill.quantity,
                      },
                    })
                  : null;
          if (!response) {
            log("warn", "Reconecte suas chaves para vender; posição mantida.");
            return;
          }
          if (!response.ok) {
            log("warn", `[REAL] Venda recusada: ${response.error}`);
            return;
          }
          setOrder(response.order);
          if (
            response.order.status !== "CLOSED / EXECUTADA" ||
            response.order.executedQty < requestedQty * 0.999999 ||
            response.order.averagePrice <= 0
          ) {
            position.orderId = response.order.orderId;
            position.pendingExit = `Ordem real pendente; confira a ${exchangeLabel(settings.exchange)}`;
            setRun(false);
            log("warn", position.pendingExit);
            return;
          }
          if (response.order.feeCurrency !== "USDT") {
            setRun(false);
            log("warn", "Taxa real em outra moeda: conciliação necessária; posição mantida.");
            return;
          }
          fill = {
            ...fill,
            quantity: response.order.executedQty,
            notional: response.order.filledTotal,
            price: response.order.averagePrice,
            fee: response.order.fee,
          };
        }
        const fraction = Math.min(1, fill.quantity / position.quantity);
        const costBasis = position.sizeUsdt * fraction;
        const allocatedEntryFee = position.entryFee * fraction;
        const gross = fill.notional - costBasis;
        const fee = allocatedEntryFee + fill.fee;
        const pnl = gross - fee;
        const residue = position.quantity - fill.quantity;
        const finished = residue <= Math.max(1e-9, position.quantity * 1e-10);
        const executionId = crypto.randomUUID();
        ledger.cash += fill.notional - fill.fee;
        ledger.dayPnl += pnl;
        const outcomePnl = (position.realizedPnl ?? 0) + pnl;
        if (finished) ledger.losses = nextLosses(ledger.losses, outcomePnl);
        ledger.records = [
          {
            id: executionId,
            time: Date.now(),
            pair: position.id,
            status: "Executada",
            mode: position.real ? "REAL" : "PAPER",
            score: position.score,
            reasons: position.reasons,
            entry: position.entry,
            exit: fill.price,
            gross,
            fee,
            entryFee: allocatedEntryFee,
            exitFee: fill.fee,
            pnl,
            partial: !finished,
            ...(finished ? { outcomePnl } : {}),
            reason,
          },
          ...ledger.records,
        ];
        fiscalRef.current.record({
          id: executionId,
          time: Date.now(),
          mode: position.real ? "REAL" : "PAPER",
          side: "sell",
          pair: position.id,
          usd: fill.notional,
        });
        if (finished) {
          ledger.positions = ledger.positions.filter((p) => p !== position);
          ledger.cooldownUntil = Date.now() + COOLDOWN_MS;
        } else {
          position.quantity = residue;
          position.sizeUsdt -= costBasis;
          position.entryFee -= allocatedEntryFee;
          position.realizedPnl = outcomePnl;
          if (half) {
            position.target1Done = true;
            position.trailed = true;
            position.peak = Math.max(position.peak, fill.price);
          } else {
            setRun(false);
            log(
              "warn",
              "Venda contabilizada; resíduo mantido para nova tentativa, sujeito ao mínimo do par.",
            );
          }
        }
        log(
          "sell",
          `[VENDA ${half ? "PARCIAL" : "FINAL"}] ${position.id} | líquido ${pnl.toFixed(4)} USDT | ${finished ? "cooldown 60s" : "saldo devolvido ao caixa; restante monitorado"}`,
        );
        applyHalt(ledger);
        save();
      } catch (error) {
        log("warn", error instanceof Error ? error.message : "Falha de execução; posição mantida");
      } finally {
        busy.current = false;
        save();
      }
    },
    [applyHalt, log, recordBlock, refreshBook, save, setRun],
  );

  useEffect(() => {
    let active = true;
    const analyze = async () => {
      if (!active) return;
      const state = store.current,
        settings = state.settings;
      const ledger = settings.real ? state.live : state.paper;
      const now = Date.now();
      if (ledger.day !== today()) {
        const allocated = ledger.positions.reduce((s, p) => s + p.sizeUsdt + p.entryFee, 0);
        ledger.day = today();
        ledger.dayPnl = 0;
        ledger.dayStart = ledger.cash + allocated;
        if (ledger.halt !== "perdas") ledger.halt = null;
        log("info", "Novo dia: limites diários reiniciados.");
        save();
      }
      const list: Candidate[] = [];
      for (const item of Object.values(gate.market.current)) {
        const filter = prefilter(item, item.quoteVolume, now);
        const spread = spreadOf(item);
        if (!filter.ok) {
          list.push({
            id: item.symbol,
            label: item.symbol,
            source: "GATE",
            price: item.price,
            change: item.change24,
            score: 0,
            reasons: [],
            safe: false,
            safeReason: filter.reason,
            quoteVolume: item.quoteVolume,
            spread,
            blockedStatus: filter.status,
            blockReason: filter.reason,
            extra: `Vol $${Math.round(item.quoteVolume / 1000)}k`,
          });
          if (runningRef.current) recordBlock(ledger, item.symbol, filter);
          continue;
        }
        blocked.current.delete(`${store.current.settings.real}-${item.symbol}`);
        const analysis = scoreJev(item, settings.weights, now);
        let bonus = 0,
          age = 0;
        const latest = item.klines.at(-1),
          previous = item.klines.at(-2);
        const gateChange =
          latest && previous && previous.c > 0 ? (latest.c / previous.c - 1) * 100 : Infinity;
        for (const pair of dex.pairs.current) {
          const identity = dex.identities.current[pair.id];
          if (!identity || !dex.safety.current[pair.id]?.ok || !item.identity) continue;
          const sameToken =
            item.identity.chain === identity.chain && item.identity.address === identity.address;
          if (!sameToken) continue;
          const signal = leadLag(
            dex.samples.current[pair.id] ?? [],
            item.identity,
            identity,
            gateChange,
            now,
          );
          if (signal.bonus > bonus) {
            bonus = signal.bonus;
            age = signal.age;
          }
        }
        const reasons = bonus
          ? [
              ...analysis.reasons,
              {
                ok: true,
                text: `Lead-Lag Dex verificado: +${bonus} pts (Dex ${age < 15000 ? "recente" : "atualizado"})`,
                pts: bonus,
                max: 10,
              },
            ]
          : analysis.reasons;
        list.push({
          id: item.symbol,
          label: item.symbol,
          source: "GATE",
          price: item.price,
          change: item.change24,
          score: Math.min(100, analysis.score + bonus),
          reasons,
          safe: analysis.safe,
          safeReason: analysis.safeReason,
          quoteVolume: item.quoteVolume,
          spread,
          leadBonus: bonus,
          leadAge: age,
          extra: `Vol $${Math.round(item.quoteVolume / 1000)}k`,
        });
      }
      for (const pair of dex.pairs.current) {
        const safety = dex.safety.current[pair.id] ?? {
          ok: false,
          reason: "Segurança não verificada",
        };
        const analysis = scoreDex(pair, proportionalHand(ledger.cash, settings.allocation));
        list.push({
          id: pair.id,
          label: `${pair.symbol}/${pair.chain === "solana" ? "SOL" : "BASE"}`,
          source: "DEX",
          price: pair.price,
          change: pair.ch5m,
          score: safety.ok ? analysis.score : 0,
          reasons: analysis.reasons,
          safe: safety.ok,
          safeReason: safety.reason,
          extra: `Liq $${Math.round(pair.liquidity / 1000)}k · Vol5m $${Math.round(pair.vol5m).toLocaleString("pt-BR")}`,
        });
      }
      list.sort((a, b) =>
        a.id === "PEARL_USDT" ? -1 : b.id === "PEARL_USDT" ? 1 : b.score - a.score,
      );
      setCandidates(list);
      let equityValue = ledger.cash;
      for (const pos of ledger.positions) {
        const mkt = gate.market.current[pos.id];
        const mark = mkt ? sellPaper(mkt, mkt.rules, pos.quantity, now) : null;
        equityValue += mark?.ok ? mark.fill.notional - mark.fill.fee : pos.sizeUsdt;
      }
      if (
        ledger.positions.length === 0 ||
        ledger.positions.every((pos) => {
          const m = gate.market.current[pos.id];
          return !m || sellPaper(m, m.rules, pos.quantity, now).ok;
        })
      ) {
        ledger.maxEquity = Math.max(ledger.maxEquity, equityValue);
        if (ledger.maxEquity > 0)
          ledger.maxDrawdown = Math.max(
            ledger.maxDrawdown,
            ((ledger.maxEquity - equityValue) / ledger.maxEquity) * 100,
          );
        ledger.equity = [...ledger.equity.slice(-1999), equityValue];
      }
      let closedAny = false;
      for (const pos of [...ledger.positions]) {
        const mkt = gate.market.current[pos.id];
        const bid = mkt?.bids[0]?.[0];
        if (!bid || !mkt?.bookTime || now - mkt.bookTime >= MAX_BOOK_AGE_MS || busy.current)
          continue;
        if (pos.pendingExit && !pos.real) {
          void closePosition(pos.id, pos.pendingExit);
          closedAny = true;
          break;
        }
        if (pos.real && pos.orderId && pos.pendingExit) continue;
        if (settings.stagedExit) {
          const decision = growthExit(pos, bid, settings, now);
          pos.peak = decision.peak;
          if (pos.target1Done) {
            pos.sl = Math.max(pos.sl, pos.peak * (1 - settings.runnerTrailPct / 100));
            pos.trailed = true;
          }
          if (decision.action !== "hold") {
            void closePosition(pos.id, decision.reason, decision.action === "half");
            closedAny = true;
            break;
          }
          continue;
        }
        const decision = evaluateJevExit(pos, bid, settings);
        pos.peak = decision.peak;
        pos.sl = decision.sl;
        pos.trailed = decision.trailed;
        pos.peakProfitPct = decision.peakProfitPct;
        if (decision.action === "tp" || decision.action === "sl" || decision.action === "smart") {
          void closePosition(pos.id, decision.reason ?? "Stop Loss");
          closedAny = true;
          break;
        }
      }
      if (ledger.positions.length > 0) setTick((v) => v + 1);
      if (closedAny) return;
      const maxPositions = Math.max(1, Math.min(10, Math.floor(settings.maxPositions || 1)));
      const slotsFree = maxPositions - ledger.positions.length;
      const scanKey = `${gate.version}-${events.eventVersion}-${dex.version}-${ledger.positions.map((p) => p.id).join(",")}`;
      if (
        !runningRef.current ||
        ledger.halt ||
        state.legacyPosition ||
        busy.current ||
        now < ledger.cooldownUntil ||
        slotsFree <= 0 ||
        scanKey === lastScan.current
      )
        return;
      lastScan.current = scanKey;
      applyHalt(ledger);
      if (ledger.halt) return;
      const openIds = new Set(ledger.positions.map((p) => p.id));
      const pool = list
        .filter(
          (c) =>
            c.source === "GATE" &&
            c.safe &&
            !openIds.has(c.id) &&
            (settings.lock === "AUTO" || c.id === settings.lock),
        )
        .sort((a, b) => b.score - a.score);
      const best = pool[0];
      if (!best || best.score < settings.trigger) {
        log(
          "scan",
          `[SCAN] ${pool.length} pares elegíveis | slots ${slotsFree}/${maxPositions} | melhor ${best?.label ?? "—"} ${best?.score ?? 0}% | limiar ${settings.trigger}%`,
        );
        return;
      }
      busy.current = true;
      try {
        const book = await afterLatency(settings.real ? 0 : settings.latencyMs, () =>
          refreshBook(best.id),
        );
        if (!runningRef.current || state.settings.real !== settings.real || ledger.halt || !active)
          return;
        if (
          ledger.positions.some((p) => p.id === best.id) ||
          ledger.positions.length >= maxPositions
        )
          return;
        const filter = prefilter(book, book.quoteVolume, Date.now());
        if (!filter.ok) {
          recordBlock(ledger, best.id, filter, best.score, best.reasons);
          return;
        }
        const intended = proportionalHand(ledger.cash, settings.allocation);
        const result = buyPaper(book, book.rules, ledger.cash, intended, Date.now());
        if (!result.ok) {
          recordBlock(ledger, best.id, result, best.score, best.reasons);
          return;
        }
        if (result.fill.notional > intended + 1e-8) {
          recordBlock(
            ledger,
            best.id,
            {
              ok: false,
              status: "Bloqueada por Ordem Mínima",
              reason: "Mínimo do par excede a mão proporcional; aumente o percentual ou a banca",
            },
            best.score,
            best.reasons,
          );
          return;
        }
        const reward = rewardCheck(
          settings.stagedExit ? settings.target1Pct : settings.tp,
          spreadOf(book) ?? Infinity,
          result.fill.slippagePct,
        );
        if (!reward.ok) {
          recordBlock(ledger, best.id, reward, best.score, best.reasons);
          return;
        }
        let fill = result.fill;
        let orderId: string | undefined;
        if (settings.real) {
          const response =
            settings.exchange === "OKX"
              ? okxKeys.current
                ? await placeOkxOrder({
                    data: {
                      credentials: okxKeys.current,
                      symbol: best.id,
                      side: "buy",
                      amount: fill.notional,
                    },
                  })
                : null
              : settings.exchange === "MEXC"
                ? mexcKeys.current
                  ? await placeMexcOrder({
                      data: {
                        credentials: mexcKeys.current,
                        symbol: best.id,
                        side: "buy",
                        amount: fill.notional,
                      },
                    })
                  : null
                : gateKeys.current
                  ? await placeGateOrder({
                      data: {
                        credentials: gateKeys.current,
                        symbol: best.id,
                        side: "buy",
                        amount: fill.notional,
                      },
                    })
                  : null;
          if (!response) {
            log("warn", "Reconecte as chaves da corretora para enviar a ordem real.");
            return;
          }
          if (!response.ok) {
            log("warn", `[REAL] ${response.error}`);
            return;
          }
          setOrder(response.order);
          orderId = response.order.orderId;
          if (
            response.order.status !== "CLOSED / EXECUTADA" ||
            response.order.executedQty <= 0 ||
            response.order.feeCurrency !== "USDT"
          ) {
            setRun(false);
            state.legacyPosition = true;
            log(
              "warn",
              `Ordem real exige conciliação na ${exchangeLabel(settings.exchange)}; automação bloqueada.`,
            );
            return;
          }
          fill = {
            ...fill,
            price: response.order.averagePrice,
            quantity: response.order.executedQty,
            notional: response.order.filledTotal,
            fee: response.order.fee,
            debit: response.order.filledTotal + response.order.fee,
          };
        }
        ledger.cash -= fill.debit;
        fiscalRef.current.record({
          id: crypto.randomUUID(),
          time: Date.now(),
          mode: settings.real ? "REAL" : "PAPER",
          side: "buy",
          pair: best.id,
          usd: fill.notional,
        });
        ledger.positions.push({
          id: best.id,
          label: best.label,
          source: "GATE",
          entry: fill.price,
          ...jevLevels(fill.price, {
            ...settings,
            tp: settings.stagedExit ? settings.target1Pct : settings.tp,
          }),
          peak: fill.price,
          trailed: false,
          sizeUsdt: fill.notional,
          quantity: fill.quantity,
          entryFee: fill.fee,
          score: best.score,
          reasons: best.reasons,
          openedAt: Date.now(),
          real: settings.real,
          ...(orderId ? { orderId } : {}),
        });
        blocked.current.delete(`${settings.real}-${best.id}`);
        log(
          "buy",
          `[COMPRA ${settings.real ? "REAL" : "PAPER"}] ${best.id} ask/média ${fmtP(fill.price)} | ${fill.notional.toFixed(4)} USDT | taxa ${fill.fee.toFixed(4)} | IA ${best.score}% | slots ${ledger.positions.length}/${maxPositions}${fill.adjusted ? " | mão ajustada ao mínimo" : ""}`,
        );
        save();
      } catch (error) {
        log("warn", error instanceof Error ? error.message : "Falha ao atualizar o livro");
      } finally {
        busy.current = false;
      }
    };
    void analyze();
    const interval = setInterval(() => void analyze(), 1000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [
    applyHalt,
    closePosition,
    dex.identities,
    dex.pairs,
    dex.safety,
    dex.samples,
    dex.version,
    events.eventVersion,
    gate.market,
    gate.version,
    log,
    recordBlock,
    refreshBook,
    save,
    setRun,
  ]);

  useEffect(() => {
    const exchange = store.current.settings.exchange;
    if (!order || order.status !== "OPEN") return;
    if (
      exchange === "OKX" ? !okxCredentials : exchange === "MEXC" ? !mexcCredentials : !credentials
    )
      return;
    const interval = setInterval(async () => {
      if (exchange === "OKX" && okxCredentials) {
        const response = await getOkxOrder({
          data: { credentials: okxCredentials, symbol: order.symbol, orderId: order.orderId },
        });
        if (response.ok) setOrder(response.order);
      } else if (exchange === "MEXC" && mexcCredentials) {
        const response = await getMexcOrder({
          data: { credentials: mexcCredentials, symbol: order.symbol, orderId: order.orderId },
        });
        if (response.ok) setOrder(response.order);
      } else if (exchange === "GATE" && credentials) {
        const response = await getGateOrder({
          data: { credentials, symbol: order.symbol, orderId: order.orderId },
        });
        if (response.ok) setOrder(response.order);
      }
    }, 3000);
    return () => clearInterval(interval);
  }, [credentials, mexcCredentials, okxCredentials, order]);
  useEffect(() => {
    let active = true;
    const poll = async () => {
      try {
        const res = await fetch("/api/bridge/signals?consume=1", { cache: "no-store" });
        if (!res.ok || !active) return;
        const data = (await res.json()) as {
          ok?: boolean;
          signals?: {
            id: string;
            source: string;
            symbol: string;
            action: string;
            score?: number;
            reason?: string;
          }[];
        };
        for (const s of data.signals ?? [])
          log(
            "info",
            `[BRIDGE ${s.source}] ${s.action.toUpperCase()} ${s.symbol}${s.score != null ? ` score ${s.score}` : ""}${s.reason ? ` — ${s.reason}` : ""}`,
          );
      } catch {
        /* bridge optional */
      }
    };
    void poll();
    const id = setInterval(poll, 15000);
    return () => {
      active = false;
      clearInterval(id);
    };
  }, [log]);
  const state = store.current,
    ledger = state.settings.real ? state.live : state.paper;
  const selectedId =
    ledger.positions[0]?.id ??
    (state.settings.lock !== "AUTO" ? state.settings.lock : "PEARL_USDT");
  const selected =
    candidates.find((c) => c.id === selectedId) ??
    candidates.find((c) => c.source === "GATE") ??
    null;
  const klines: Kline[] = selected ? (gate.market.current[selected.id]?.klines ?? []) : [];
  const positionsView = ledger.positions.map((pos) => {
    const mkt = gate.market.current[pos.id];
    const liq = mkt ? sellPaper(mkt, mkt.rules, pos.quantity, Date.now()) : null;
    const pnl = liq?.ok ? paperPnl(pos.sizeUsdt, pos.entryFee, pos.quantity, liq.fill.price) : null;
    return {
      ...pos,
      currentPrice: liq?.ok ? liq.fill.price : 0,
      pnl,
      liquidationOk: Boolean(liq?.ok),
    };
  });
  const equity =
    ledger.cash +
    positionsView.reduce(
      (sum, pos) =>
        sum +
        (pos.liquidationOk && pos.pnl
          ? pos.sizeUsdt + pos.pnl.gross - pos.entryFee - (pos.pnl.exitFee ?? 0)
          : pos.sizeUsdt),
      0,
    );
  const cooldown = cooldownRemaining(ledger.cooldownUntil, Date.now());
  const status =
    ledger.halt === "stop"
      ? "STOP DIÁRIO ATINGIDO"
      : ledger.halt === "meta"
        ? "META DIÁRIA ATINGIDA"
        : ledger.halt === "perdas"
          ? "3 PERDAS CONSECUTIVAS"
          : state.legacyPosition
            ? "CONFERIR POSIÇÃO ANTERIOR"
            : ledger.positions.length
              ? `${ledger.positions.length} POSIÇÃO(ÕES)`
              : cooldown > 0
                ? `COOLDOWN ${cooldown}s`
                : running
                  ? "IA JEV ESCANEANDO"
                  : "ROBÔ PAUSADO";
  const metrics = performance(ledger.records, ledger.equity);
  const updateSettings = (patch: Partial<Settings>) => {
    if (busy.current || state.paper.positions.length || state.live.positions.length) {
      log(
        "warn",
        "Ajustes bloqueados durante posições abertas ou execução; feche as operações primeiro.",
      );
      return;
    }
    if (patch.real && !activeKeys()) {
      log(
        "warn",
        `Conecte a ${exchangeLabel(state.settings.exchange)} antes de selecionar dinheiro real.`,
      );
      return;
    }
    const next = {
      ...state.settings,
      ...patch,
      handMode: "percent" as const,
      intervalSeconds: 5,
      autoPause: true,
      maxPositions: Math.max(
        1,
        Math.min(10, Math.floor(Number(patch.maxPositions ?? state.settings.maxPositions ?? 3))),
      ),
      smartExitMinProfitPct: Math.max(
        0.1,
        Number(patch.smartExitMinProfitPct ?? state.settings.smartExitMinProfitPct ?? 1.2),
      ),
      smartExitGivebackPct: Math.max(
        5,
        Math.min(
          90,
          Number(patch.smartExitGivebackPct ?? state.settings.smartExitGivebackPct ?? 35),
        ),
      ),
    };
    if (
      ![
        next.tp,
        next.sl,
        next.fixedUsdt,
        next.dailyGoalPct,
        next.dailyStopPct,
        next.trailTrigger,
        next.trailDistance,
        next.maxPositions,
        next.smartExitMinProfitPct,
        next.smartExitGivebackPct,
      ].every((n) => Number.isFinite(n) && n > 0) ||
      !Number.isFinite(next.latencyMs) ||
      next.latencyMs < 0 ||
      next.latencyMs > 10_000 ||
      next.allocation <= 0 ||
      next.allocation > 1
    ) {
      log("warn", "Parâmetros inválidos; alteração não aplicada.");
      return;
    }
    if (
      ![next.target1Pct, next.runnerTrailPct, next.maxHoldMinutes, next.dexMinLiquidity].every(
        (n) => Number.isFinite(n) && n > 0,
      ) ||
      next.runnerTrailPct >= 100
    ) {
      log("warn", "Alvo, tempo, liquidez ou trailing inválido.");
      return;
    }
    state.settings = next;
    lastScan.current = "";
    save();
  };
  return {
    fiscal,
    dexError: dex.error,
    settings: state.settings,
    positions: positionsView,
    position: positionsView[0] ?? null,
    paperBalance: state.settings.real ? state.paper.cash : equity,
    realBalance: state.settings.real ? equity : state.live.cash,
    cash: ledger.cash,
    dayStart: ledger.dayStart,
    dayPnl: ledger.dayPnl,
    trades: ledger.records,
    legacyTrades: state.legacy,
    legacyPosition: state.legacyPosition,
    halted: Boolean(ledger.halt),
    halt: ledger.halt,
    losses: ledger.losses,
    running,
    logs,
    candidates,
    selected,
    klines,
    status,
    order,
    openPnl: positionsView[0]?.pnl ?? null,
    currentPrice: positionsView[0]?.currentPrice ?? 0,
    metrics: {
      ...metrics,
      fees: metrics.fees + ledger.positions.reduce((s, p) => s + p.entryFee, 0),
      drawdown: ledger.equity.length > 1 ? ledger.maxDrawdown : null,
    },
    connected: gate.connected,
    eventConnected: events.connected,
    marketError: gate.error,
    lastUpdate: gate.lastUpdate,
    usdBrl: gate.usdBrl.current,
    dexLastUpdate: dex.lastUpdate,
    cooldown,
    metadataReady: Boolean(selected && gate.market.current[selected.id]?.rules),
    updateSettings,
    updateRealBalance: (value: number) => {
      if (!state.live.positions.length) {
        state.live.cash = value;
        if (!state.live.records.length) state.live.dayStart = value;
        save();
      }
    },
    start: () => {
      applyHalt(ledger);
      if (ledger.halt || state.legacyPosition || busy.current) {
        log("warn", "Trava ativa; confira o alerta antes de retomar.");
        return;
      }
      if (state.settings.real && !activeKeys()) {
        log("warn", `Reconecte a ${exchangeLabel(state.settings.exchange)}.`);
        return;
      }
      setRun(true);
      lastScan.current = "";
      log("info", `IA Jev iniciada em ${state.settings.real ? "REAL" : "PAPER"}.`);
    },
    stop: () => {
      setRun(false);
      log("info", "Motor pausado; proteção da posição permanece ativa.");
    },
    closeNow: (positionId?: string) => {
      const id = positionId ?? ledger.positions[0]?.id;
      if (id) void closePosition(id, "Saída manual");
    },
    resumeLosses: () => {
      if (ledger.halt !== "perdas" || ledger.positions.length || busy.current) return;
      ledger.losses = 0;
      ledger.halt = null;
      save();
      log("info", "Trava de perdas rearmada explicitamente; motor permanece pausado.");
    },
    reset: () => {
      if (
        busy.current ||
        state.paper.positions.length ||
        state.live.positions.length ||
        state.settings.real
      ) {
        log("warn", "Reinício bloqueado: posição/execução ativa ou modo real selecionado.");
        return;
      }
      state.paper = freshLedger(17);
      state.legacyPosition = false;
      setRun(false);
      blocked.current.clear();
      save();
      log("info", "Simulação reiniciada em 17 USDT. Histórico legado preservado separadamente.");
    },
  };
}
export const fmtP = (price: number) =>
  price >= 1 ? price.toFixed(4) : price >= 0.01 ? price.toFixed(6) : price.toPrecision(4);
