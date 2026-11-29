import { createServerFn } from "@tanstack/react-start";
import type { GateBalanceResult, GateCredentials, GateOrder, GateOrderResult } from "@/lib/gateio";

const HOST = "https://api.binance.com";
const encoder = new TextEncoder();

type BinanceRawOrder = {
  symbol: string;
  orderId: number;
  status: string;
  side: "BUY" | "SELL";
  executedQty?: string;
  cummulativeQuoteQty?: string;
  fills?: { commission: string; commissionAsset: string; price: string; qty: string }[];
};

function validateCredentials(credentials: GateCredentials) {
  if (
    !credentials ||
    credentials.apiKey.trim().length < 8 ||
    credentials.apiSecret.trim().length < 8
  )
    throw new Error("Informe uma API Key e uma Secret Key válidas da Binance.");
  return { apiKey: credentials.apiKey.trim(), apiSecret: credentials.apiSecret.trim() };
}

function validSymbol(symbol: string) {
  if (!/^[A-Z0-9]{1,24}_USDT$/.test(symbol)) throw new Error("Par USDT inválido.");
  return symbol.replace("_", "");
}

async function sign(secret: string, query: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(query));
  return [...new Uint8Array(signature)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function signedRequest<T>(
  credentials: GateCredentials,
  method: "GET" | "POST",
  path: string,
  values: Record<string, string>,
) {
  const { apiKey, apiSecret } = validateCredentials(credentials);
  const params = new URLSearchParams({
    ...values,
    recvWindow: "5000",
    timestamp: String(Date.now()),
  });
  const query = params.toString();
  const response = await fetch(
    `${HOST}${path}?${query}&signature=${await sign(apiSecret, query)}`,
    {
      method,
      headers: { "X-MBX-APIKEY": apiKey },
    },
  );
  const body = (await response.json().catch(() => ({}))) as T & { msg?: string };
  if (!response.ok) throw new Error(body.msg ?? `Binance respondeu HTTP ${response.status}`);
  return body;
}

function normalizeOrder(raw: BinanceRawOrder, symbol: string): GateOrder {
  const fills = raw.fills ?? [];
  const executedQty = Number(raw.executedQty ?? 0);
  const filledTotal = Number(raw.cummulativeQuoteQty ?? 0);
  return {
    orderId: String(raw.orderId),
    symbol,
    side: raw.side === "SELL" ? "sell" : "buy",
    status:
      raw.status === "FILLED"
        ? "CLOSED / EXECUTADA"
        : raw.status === "CANCELED"
          ? "CANCELLED"
          : "OPEN",
    averagePrice: executedQty > 0 ? filledTotal / executedQty : 0,
    executedQty,
    filledTotal,
    fee: fills.reduce((total, fill) => total + Number(fill.commission), 0),
    feeCurrency:
      fills.length && fills.every((fill) => fill.commissionAsset === "USDT")
        ? "USDT"
        : (fills[0]?.commissionAsset ?? ""),
    updatedAt: Date.now(),
  };
}

export const testBinanceConnection = createServerFn({ method: "POST" })
  .inputValidator((data: { credentials: GateCredentials }) => {
    validateCredentials(data.credentials);
    return data;
  })
  .handler(async ({ data }): Promise<GateBalanceResult> => {
    try {
      const account = await signedRequest<{
        balances?: { asset: string; free: string; locked: string }[];
      }>(data.credentials, "GET", "/api/v3/account", {});
      const usdt = account.balances?.find((balance) => balance.asset === "USDT");
      return { ok: true, available: Number(usdt?.free ?? 0), locked: Number(usdt?.locked ?? 0) };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Falha ao consultar saldo na Binance.",
      };
    }
  });

export const placeBinanceOrder = createServerFn({ method: "POST" })
  .inputValidator(
    (data: {
      credentials: GateCredentials;
      symbol: string;
      side: "buy" | "sell";
      amount: number;
    }) => {
      validSymbol(data.symbol);
      validateCredentials(data.credentials);
      if (!Number.isFinite(data.amount) || data.amount <= 0 || data.amount > 1_000_000)
        throw new Error("Valor da ordem inválido.");
      return data;
    },
  )
  .handler(async ({ data }): Promise<GateOrderResult> => {
    try {
      const symbol = validSymbol(data.symbol);
      let quantity: string | undefined;
      if (data.side === "sell") {
        const infoResponse = await fetch(`${HOST}/api/v3/exchangeInfo?symbol=${symbol}`);
        const info = (await infoResponse.json().catch(() => ({}))) as {
          symbols?: {
            status: string;
            filters: { filterType: string; stepSize?: string; minQty?: string }[];
          }[];
          msg?: string;
        };
        if (!infoResponse.ok)
          throw new Error(info.msg ?? `Binance respondeu HTTP ${infoResponse.status}`);
        const market = info.symbols?.[0];
        if (market?.status !== "TRADING")
          throw new Error("Este par não está disponível para negociação Spot na Binance.");
        const quantityFilter =
          market.filters.find(
            (filter) => filter.filterType === "MARKET_LOT_SIZE" && Number(filter.stepSize) > 0,
          ) ?? market.filters.find((filter) => filter.filterType === "LOT_SIZE");
        if (!quantityFilter?.stepSize)
          throw new Error("A Binance não informou a precisão de quantidade deste par.");
        const stepSize = Number(quantityFilter.stepSize);
        const precision = Math.max(
          0,
          (quantityFilter.stepSize.split(".")[1] ?? "").replace(/0+$/, "").length,
        );
        const rounded = Math.floor((data.amount + stepSize * 1e-10) / stepSize) * stepSize;
        if (rounded < Number(quantityFilter.minQty ?? 0))
          throw new Error("Quantidade abaixo do mínimo permitido pela Binance.");
        quantity = rounded.toFixed(precision);
      }
      const values: Record<string, string> = {
        symbol,
        side: data.side.toUpperCase(),
        type: "MARKET",
        ...(data.side === "buy"
          ? { quoteOrderQty: data.amount.toFixed(2) }
          : { quantity: quantity! }),
        newOrderRespType: "FULL",
      };
      const raw = await signedRequest<BinanceRawOrder>(
        data.credentials,
        "POST",
        "/api/v3/order",
        values,
      );
      return { ok: true, order: normalizeOrder(raw, data.symbol) };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "A Binance recusou a ordem.",
      };
    }
  });

export const getBinanceOrder = createServerFn({ method: "POST" })
  .inputValidator((data: { credentials: GateCredentials; symbol: string; orderId: string }) => {
    validSymbol(data.symbol);
    validateCredentials(data.credentials);
    if (!/^\d{1,24}$/.test(data.orderId)) throw new Error("ID da ordem inválido.");
    return data;
  })
  .handler(async ({ data }): Promise<GateOrderResult> => {
    try {
      const raw = await signedRequest<BinanceRawOrder>(data.credentials, "GET", "/api/v3/order", {
        symbol: validSymbol(data.symbol),
        orderId: data.orderId,
      });
      return { ok: true, order: normalizeOrder(raw, data.symbol) };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Falha ao consultar a ordem na Binance.",
      };
    }
  });
