import { describe, expect, it } from "vitest";
import { ordinal, rateMatch } from "@/lib/rating";

const fresh = () => ({ mu: 25, sigma: 25 / 3 });

describe("rating", () => {
  it("a win raises the winner's mu and lowers the loser's", () => {
    const [a, b] = rateMatch(fresh(), fresh(), 0);
    expect(a.mu).toBeGreaterThan(25);
    expect(b.mu).toBeLessThan(25);
    const [c, d] = rateMatch(fresh(), fresh(), 1);
    expect(c.mu).toBeLessThan(25);
    expect(d.mu).toBeGreaterThan(25);
    expect(c.mu).toBeCloseTo(b.mu, 9);
  });

  it("a draw between equals keeps mu equal and shrinks sigma", () => {
    const [a, b] = rateMatch(fresh(), fresh(), null);
    expect(a.mu).toBeCloseTo(b.mu, 9);
    expect(a.mu).toBeCloseTo(25, 9);
    expect(a.sigma).toBeLessThan(25 / 3);
    expect(b.sigma).toBeLessThan(25 / 3);
  });

  it("ordinal is mu - 3 sigma and orders a confident bot above an uncertain one", () => {
    expect(ordinal(fresh())).toBeCloseTo(0, 9);
    expect(ordinal({ mu: 30, sigma: 2 })).toBe(24);
    const ladder = [{ mu: 30, sigma: 8 }, { mu: 28, sigma: 1 }, { mu: 25, sigma: 25 / 3 }].sort((x, y) => ordinal(y) - ordinal(x));
    expect(ladder[0]).toEqual({ mu: 28, sigma: 1 });
  });
});
