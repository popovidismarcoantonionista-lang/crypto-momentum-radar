import type { GateBalanceResult, GateCredentials, GateOrder, GateOrderResult } from "@/lib/gateio";

export type OkxCredentials = GateCredentials & { apiPassphrase: string };
export type OkxOrder = GateOrder;
export type OkxOrderResult = GateOrderResult;
export type OkxBalanceResult = GateBalanceResult;

export function toOkxInstId(symbol: string) {
  if (symbol.endsWith("_USDT")) return `${symbol.slice(0, -5)}-USDT`;
  if (symbol.endsWith("USDT") && !symbol.includes("-")) return `${symbol.slice(0, -4)}-USDT`;
  return symbol.replace(/_/g, "-");
}
