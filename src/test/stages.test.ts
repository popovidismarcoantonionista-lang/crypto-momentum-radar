import { describe, expect, it } from "vitest";
import { classifyStages, type StageToken } from "@/hooks/useTokenStages";
const t = (id: string, ageHours: number, extra: Partial<StageToken> = {}): StageToken => ({
  id, symbol: id, name: id, network: "solana", url: "", price: 1, liquidity: 0, vol24h: 0, ch1h: 0, ch24h: 0, ageHours, ...extra,
});
describe("classifyStages", () => {
  it("token com menos de 6h é recém-nascido", () => {
    expect(classifyStages([t("a", 2)]).born.map((x) => x.id)).toEqual(["a"]);
  });
  it("crescendo exige idade entre 6h e 14 dias e alta em 24h", () => {
    const s = classifyStages([t("up", 48, { ch24h: 30 }), t("down", 48, { ch24h: -5 })]);
    expect(s.growing.map((x) => x.id)).toEqual(["up"]);
  });
  it("consolidado exige mais de 14 dias e liquidez >= US$1M", () => {
    const s = classifyStages([t("big", 400, { liquidity: 2e6 }), t("small", 400, { liquidity: 5e5 })]);
    expect(s.consolidated.map((x) => x.id)).toEqual(["big"]);
  });
});
