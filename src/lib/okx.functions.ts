import { createServerFn } from "@tanstack/react-start";
import type { GateBalanceResult, GateOrder, GateOrderResult, GateOrderStatus } from "@/lib/gateio";

export type OkxCredentials = { apiKey: string; apiSecret: string; passphrase: string };

const HOST = "https://www.okx.com";
const encoder = new TextEncoder();

type OkxEnvelope<T> = { code?: string; msg?: string; data?: T };

type OkxBalance = {
  details?: { ccy: string; availBal: string; frozenBal: string }[];
};

type OkxOrder = {
  ordId: string;
  sCode?: string;
  sMsg?: string;
  instId: string;
  side: string;
  state: string;
  avgPx?: string;
  accFillSz?: string;
  fee?: string;
  feeCcy?: string;
};

function validateCredentials(credentials: OkxCredentials) {
  if (
    !credentials ||
    credentials.apiKey.trim().length < 8 ||
    credentials.apiSecret.trim().length < 8 ||
    credentials.passphrase.trim().length < 1
  ) {
    throw new Error("Informe uma API Key, Secret Key e Passphrase válidas da OKX.");
  }
  return {
    apiKey: credentials.apiKey.trim(),
    apiSecret: credentials.apiSecret.trim(),
    passphrase: credentials.passphrase.trim(),
  };
}

function validSymbol(symbol: string) {
  if (!/^[A-Z0-9]{1,24}_USDT$/.test(symbol)) throw new Error("Par USDT inválido.");
  return symbol.replace("_", "-");
}

async function sign(secret: string, value: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

async function signedRequest<T>(
  credentials: OkxCredentials,
  method: "GET" | "POST",
  requestPath: string,
  body?: Record<string, string>,
): Promise<T> {
  const { apiKey, apiSecret, passphrase } = validateCredentials(credentials);
  const timestamp = new Date().toISOString();
  const bodyText = body ? JSON.stringify(body) : "";
  const signature = await sign(apiSecret, `${timestamp}${method}${requestPath}${bodyText}`);
  const response = await fetch(`${HOST}${requestPath}`, {
    method,
    headers: {
      "OK-ACCESS-KEY": apiKey,
      "OK-ACCESS-SIGN": signature,
      "OK-ACCESS-TIMESTAMP": timestamp,
      "OK-ACCESS-PASSPHRASE": passphrase,
      "Content-Type": "application/json",
    },
    ...(bodyText ? { body: bodyText } : {}),
  });
  const envelope = (await response.json().catch(() => ({}))) as OkxEnvelope<T>;
  if (!response.ok || envelope.code !== "0") {
    throw new Error(envelope.msg || `A OKX respondeu HTTP ${response.status}.`);
  }
  return (envelope.data ?? []) as T;
}

export const testOkxConnection = createServerFn({ method: "POST" })
  .inputValidator((data: { credentials: OkxCredentials }) => {
    validateCredentials(data.credentials);
    return data;
  })
  .handler(async ({ data }): Promise<GateBalanceResult> => {
    try {
      const account = await signedRequest<OkxBalance[]>(
        data.credentials,
        "GET",
        "/api/v5/account/balance?ccy=USDT",
      );
      const usdt = account[0]?.details?.find((asset) => asset.ccy === "USDT");
      return {
        ok: true,
        available: Number(usdt?.availBal ?? 0),
        locked: Number(usdt?.frozenBal ?? 0),
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Falha ao consultar o saldo na OKX.",
      };
    }
  });

function normalizeOrder(raw: OkxOrder, symbol: string): GateOrder {
  const executedQty = Number(raw.accFillSz ?? 0);
  const averagePrice = Number(raw.avgPx ?? 0);
  const filledTotal = executedQty * averagePrice;
  const statusMap: Record<string, GateOrderStatus> = {
    filled: "CLOSED / EXECUTADA",
    live: "OPEN",
    partially_filled: "OPEN",
    canceled: "CANCELLED",
    mmp_canceled: "CANCELLED",
  };
  return {
    orderId: raw.ordId,
    symbol,
    side: raw.side === "sell" ? "sell" : "buy",
    status: statusMap[raw.state] ?? "OPEN",
    averagePrice,
    executedQty,
    filledTotal,
    fee: Math.abs(Number(raw.fee ?? 0)),
    feeCurrency: raw.feeCcy ?? "USDT",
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
      if (!Number.isFinite(data.amount) || data.amount <= 0 || data.amount > 1_000_000) {
        throw new Error("Valor da ordem inválido.");
      }
      validateCredentials(data.credentials);
      return data;
    },
  )
  .handler(async ({ data }): Promise<GateOrderResult> => {
    try {
      const instId = validSymbol(data.symbol);
      const body = {
        instId,
        tdMode: "cash",
        side: data.side,
        ordType: "market",
        sz:
          data.side === "buy"
            ? data.amount.toFixed(2)
            : data.amount.toFixed(8).replace(/0+$/, "").replace(/\.$/, ""),
        tgtCcy: data.side === "buy" ? "quote_ccy" : "base_ccy",
      };
      const created = await signedRequest<{ ordId: string; sCode?: string; sMsg?: string }[]>(
        data.credentials,
        "POST",
        "/api/v5/trade/order",
        body,
      );
      if (created[0]?.sCode && created[0].sCode !== "0") {
        throw new Error(created[0].sMsg || "A OKX recusou a ordem.");
      }
      const ordId = created[0]?.ordId;
      if (!ordId) throw new Error("A OKX não retornou o identificador da ordem.");
      try {
        const order = await signedRequest<OkxOrder[]>(
          data.credentials,
          "GET",
          `/api/v5/trade/order?instId=${encodeURIComponent(instId)}&ordId=${encodeURIComponent(ordId)}`,
        );
        if (order[0]) return { ok: true, order: normalizeOrder(order[0], data.symbol) };
      } catch {
        // A ordem já foi aceita; não transforme uma falha na consulta em um sinal para reenviá-la.
      }
      return {
        ok: true,
        order: {
          orderId: ordId,
          symbol: data.symbol,
          side: data.side,
          status: "OPEN",
          averagePrice: 0,
          executedQty: 0,
          filledTotal: 0,
          fee: 0,
          feeCurrency: "USDT",
          updatedAt: Date.now(),
        },
      };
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
      const instId = validSymbol(data.symbol);
      const response = await signedRequest<OkxOrder[]>(
        data.credentials,
        "GET",
        `/api/v5/trade/order?instId=${encodeURIComponent(instId)}&ordId=${encodeURIComponent(data.orderId)}`,
      );
      if (!response[0]) throw new Error("A OKX não encontrou essa ordem.");
      return { ok: true, order: normalizeOrder(response[0], data.symbol) };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Falha ao consultar a ordem na OKX.",
      };
    }
  });
