import { createServerFn } from "@tanstack/react-start";
import type {
  GateBalanceResult,
  GateCredentials,
  GateOrder,
  GateOrderResult,
  GateOrderStatus,
} from "@/lib/gateio";
import { toOkxInstId } from "@/lib/okx";

const HOST = "https://www.okx.com";
const encoder = new TextEncoder();

type OkxCredentials = GateCredentials & { apiPassphrase?: string };

function validateCredentials(credentials: OkxCredentials) {
  const apiKey = credentials?.apiKey?.trim() ?? "";
  const apiSecret = credentials?.apiSecret?.trim() ?? "";
  const apiPassphrase = credentials?.apiPassphrase?.trim() ?? "";
  if (apiKey.length < 8 || apiSecret.length < 8 || apiPassphrase.length < 1) {
    throw new Error("Informe API Key, Secret Key e Passphrase válidas da OKX.");
  }
  return { apiKey, apiSecret, apiPassphrase };
}

function validSymbol(symbol: string) {
  if (!/^[A-Z0-9]{1,24}_USDT$/.test(symbol)) throw new Error("Par USDT inválido.");
  return symbol;
}

async function sign(secret: string, message: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  let binary = "";
  for (const b of new Uint8Array(sig)) binary += String.fromCharCode(b);
  return btoa(binary);
}

async function okxRequest<T>(
  credentials: OkxCredentials,
  method: "GET" | "POST",
  requestPath: string,
  body?: Record<string, unknown>,
): Promise<T> {
  const { apiKey, apiSecret, apiPassphrase } = validateCredentials(credentials);
  const bodyStr = body ? JSON.stringify(body) : "";
  const timestamp = new Date().toISOString();
  const signature = await sign(apiSecret, `${timestamp}${method}${requestPath}${bodyStr}`);
  const response = await fetch(`${HOST}${requestPath}`, {
    method,
    headers: {
      "OK-ACCESS-KEY": apiKey,
      "OK-ACCESS-SIGN": signature,
      "OK-ACCESS-TIMESTAMP": timestamp,
      "OK-ACCESS-PASSPHRASE": apiPassphrase,
      "Content-Type": "application/json",
    },
    ...(bodyStr ? { body: bodyStr } : {}),
  });
  const json = (await response.json().catch(() => ({}))) as {
    code?: string;
    msg?: string;
    data?: T;
  };
  if (!response.ok || json.code !== "0") {
    throw new Error(json.msg ?? `OKX respondeu HTTP ${response.status}`);
  }
  return json.data as T;
}

export const testOkxConnection = createServerFn({ method: "POST" })
  .inputValidator((data: { credentials: OkxCredentials }) => data)
  .handler(async ({ data }): Promise<GateBalanceResult> => {
    try {
      const rows = await okxRequest<
        Array<{ details?: Array<{ ccy: string; availBal: string; frozenBal?: string; cashBal?: string }> }>
      >(data.credentials, "GET", "/api/v5/account/balance?ccy=USDT");
      const detail = rows?.[0]?.details?.find((d) => d.ccy === "USDT");
      return {
        ok: true,
        available: Number(detail?.availBal ?? 0),
        locked: Number(detail?.frozenBal ?? 0),
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Falha ao consultar o saldo na OKX.",
      };
    }
  });

type RawOkxOrder = {
  ordId?: string;
  instId?: string;
  side?: string;
  state?: string;
  avgPx?: string;
  accFillSz?: string;
  fillSz?: string;
  fee?: string;
  feeCcy?: string;
  sCode?: string;
  sMsg?: string;
};

function normalizeOrder(raw: RawOkxOrder, symbol: string, side: "buy" | "sell"): GateOrder {
  const executedQty = Number(raw.accFillSz ?? raw.fillSz ?? 0);
  const averagePrice = Number(raw.avgPx ?? 0);
  const filledTotal = executedQty > 0 && averagePrice > 0 ? executedQty * averagePrice : 0;
  const statusMap: Record<string, GateOrderStatus> = {
    filled: "CLOSED / EXECUTADA",
    partially_filled: "OPEN",
    live: "OPEN",
    canceled: "CANCELLED",
    mmp_canceled: "CANCELLED",
  };
  const feeRaw = Math.abs(Number(raw.fee ?? 0));
  const feeCurrency = raw.feeCcy ?? "USDT";
  const fee = feeCurrency === "USDT" ? feeRaw : 0;
  return {
    orderId: String(raw.ordId ?? ""),
    symbol,
    side,
    status: statusMap[raw.state ?? ""] ?? "OPEN",
    averagePrice,
    executedQty,
    filledTotal,
    fee,
    feeCurrency,
    updatedAt: Date.now(),
  };
}

export const placeOkxOrder = createServerFn({ method: "POST" })
  .inputValidator(
    (data: {
      credentials: OkxCredentials;
      symbol: string;
      side: "buy" | "sell";
      amount: number;
    }) => {
      validSymbol(data.symbol);
      if (data.side !== "buy" && data.side !== "sell") throw new Error("Lado da ordem inválido.");
      if (!Number.isFinite(data.amount) || data.amount <= 0 || data.amount > 1_000_000)
        throw new Error("Valor da ordem inválido.");
      validateCredentials(data.credentials);
      return data;
    },
  )
  .handler(async ({ data }): Promise<GateOrderResult> => {
    try {
      const instId = toOkxInstId(data.symbol);
      const body: Record<string, string> = {
        instId,
        tdMode: "cash",
        side: data.side,
        ordType: "market",
      };
      if (data.side === "buy") {
        body["tgtCcy"] = "quote_ccy";
        body["sz"] = data.amount.toFixed(2);
      } else {
        body["sz"] = data.amount.toFixed(8).replace(/0+$/, "").replace(/\.$/, "");
      }
      const placed = await okxRequest<RawOkxOrder[]>(data.credentials, "POST", "/api/v5/trade/order", body);
      const first = placed?.[0];
      if (!first?.ordId || (first.sCode && first.sCode !== "0")) {
        throw new Error(first?.sMsg ?? "A OKX recusou a ordem.");
      }
      const detailPath = `/api/v5/trade/order?instId=${encodeURIComponent(instId)}&ordId=${encodeURIComponent(first.ordId)}`;
      const detail = await okxRequest<RawOkxOrder[]>(data.credentials, "GET", detailPath);
      const order = detail?.[0] ?? first;
      return { ok: true, order: normalizeOrder(order, data.symbol, data.side) };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "A OKX recusou a ordem.",
      };
    }
  });

export const getOkxOrder = createServerFn({ method: "POST" })
  .inputValidator((data: { credentials: OkxCredentials; symbol: string; orderId: string }) => {
    validSymbol(data.symbol);
    if (!/^[A-Za-z0-9-]{1,64}$/.test(data.orderId)) throw new Error("ID da ordem inválido.");
    validateCredentials(data.credentials);
    return data;
  })
  .handler(async ({ data }): Promise<GateOrderResult> => {
    try {
      const instId = toOkxInstId(data.symbol);
      const detailPath = `/api/v5/trade/order?instId=${encodeURIComponent(instId)}&ordId=${encodeURIComponent(data.orderId)}`;
      const detail = await okxRequest<RawOkxOrder[]>(data.credentials, "GET", detailPath);
      const raw = detail?.[0];
      if (!raw) throw new Error("Ordem não encontrada na OKX.");
      const side = raw.side?.toLowerCase() === "sell" ? "sell" : "buy";
      return { ok: true, order: normalizeOrder(raw, data.symbol, side) };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Falha ao consultar a ordem.",
      };
    }
  });
