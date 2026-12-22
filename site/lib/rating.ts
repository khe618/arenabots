import { rate } from "openskill";

export type Rating = { mu: number; sigma: number };

export const DEFAULT_MU = 25;
export const DEFAULT_SIGMA = 25 / 3;

/**
 * OpenSkill (Weng-Lin) update for one 1v1 match.
 * winner: 0 = a won, 1 = b won, null = draw (equal ranks).
 */
export function rateMatch(a: Rating, b: Rating, winner: 0 | 1 | null): [Rating, Rating] {
  const rank = winner === null ? [1, 1] : winner === 0 ? [1, 2] : [2, 1];
  const [[na], [nb]] = rate([[{ mu: a.mu, sigma: a.sigma }], [{ mu: b.mu, sigma: b.sigma }]], { rank });
  return [
    { mu: na.mu, sigma: na.sigma },
    { mu: nb.mu, sigma: nb.sigma },
  ];
}

/** Ladder order key: mu - 3 sigma. */
export function ordinal(r: Rating): number {
  return r.mu - 3 * r.sigma;
}
