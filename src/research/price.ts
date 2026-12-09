import type { SearchHit } from "../tutti/gateway.js";

/**
 * Parses tutti's price text into CHF. Returns 0 for free items and undefined when there is
 * no number ("Auf Anfrage", "Tausch", missing).
 */
export function parsePrice(text: string | undefined): number | undefined {
  if (!text) return undefined;
  const t = text.trim();
  if (/^(gratis|free|gratuit|gratuito|zu verschenken)$/i.test(t)) return 0;
  const m = t.replace(/[’'`\s]/g, "").match(/(\d+(?:[.,]\d{1,2})?)/);
  if (!m?.[1]) return undefined;
  const value = Number(m[1].replace(",", "."));
  return Number.isFinite(value) ? value : undefined;
}

/** Linear-interpolated quantile of a sorted array. */
function quantile(sorted: number[], q: number): number {
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  const a = sorted[lo] ?? 0;
  const b = sorted[hi] ?? a;
  return a + (b - a) * (pos - lo);
}

const round = (n: number) => Math.round(n * 100) / 100;

export interface PriceStats {
  /** Listings with a price above 0. */
  priced: number;
  free: number;
  without_price: number;
  min?: number;
  p25?: number;
  median?: number;
  p75?: number;
  max?: number;
}

export function priceStats(prices: (number | undefined)[]): PriceStats {
  const positive = prices
    .filter((p): p is number => p !== undefined && p > 0)
    .sort((a, b) => a - b);
  const stats: PriceStats = {
    priced: positive.length,
    free: prices.filter((p) => p === 0).length,
    without_price: prices.filter((p) => p === undefined).length,
  };
  if (!positive.length) return stats;
  return {
    ...stats,
    min: positive[0],
    p25: round(quantile(positive, 0.25)),
    median: round(quantile(positive, 0.5)),
    p75: round(quantile(positive, 0.75)),
    max: positive[positive.length - 1],
  };
}

export interface ResearchedListing {
  title: string;
  price?: number;
  price_text?: string;
  category?: string;
  location?: string;
  listed_at?: string;
  url: string;
}

export function researched(hit: SearchHit, url: string): ResearchedListing {
  const price = parsePrice(hit.priceText);
  return {
    title: hit.title,
    ...(price !== undefined ? { price } : {}),
    ...(hit.priceText ? { price_text: hit.priceText } : {}),
    ...(hit.categoryLabel || hit.category ? { category: hit.categoryLabel ?? hit.category } : {}),
    ...(hit.location || hit.postcode
      ? { location: [hit.postcode, hit.location].filter(Boolean).join(" ") }
      : {}),
    ...(hit.timestamp ? { listed_at: hit.timestamp.slice(0, 10) } : {}),
    url,
  };
}
