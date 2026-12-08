/**
 * Default per-message rates (USD) used for campaign cost ESTIMATES only.
 * Meta charges per delivered template message by category and recipient country.
 * These numbers are approximate examples: update them in Settings → Pricing from
 * Meta's current rate card before relying on estimates.
 * Keys are country calling codes; "default" is used for anything not listed.
 */
export const DEFAULT_PRICING: Record<string, Record<string, number>> = {
  default: { MARKETING: 0.06, UTILITY: 0.008, AUTHENTICATION: 0.008 },
  '1': { MARKETING: 0.025, UTILITY: 0.004, AUTHENTICATION: 0.0135 },
  '44': { MARKETING: 0.0529, UTILITY: 0.022, AUTHENTICATION: 0.0358 },
  '49': { MARKETING: 0.1365, UTILITY: 0.055, AUTHENTICATION: 0.0768 },
  '52': { MARKETING: 0.0305, UTILITY: 0.0085, AUTHENTICATION: 0.0239 },
  '55': { MARKETING: 0.0625, UTILITY: 0.0068, AUTHENTICATION: 0.0315 },
  '62': { MARKETING: 0.0411, UTILITY: 0.025, AUTHENTICATION: 0.03 },
  '91': { MARKETING: 0.0118, UTILITY: 0.0014, AUTHENTICATION: 0.0014 },
  '92': { MARKETING: 0.0473, UTILITY: 0.0054, AUTHENTICATION: 0.0326 },
  '234': { MARKETING: 0.0516, UTILITY: 0.0067, AUTHENTICATION: 0.0287 },
  '971': { MARKETING: 0.0384, UTILITY: 0.0157, AUTHENTICATION: 0.0178 },
};

/** Unique business-initiated recipients allowed per rolling 24h for each tier. */
export const TIER_LIMITS: Record<string, number> = {
  TIER_50: 50,
  TIER_250: 250,
  TIER_1K: 1000,
  TIER_2K: 2000,
  TIER_10K: 10000,
  TIER_100K: 100000,
  TIER_UNLIMITED: Number.POSITIVE_INFINITY,
};

export function rateFor(pricing: Record<string, Record<string, number>>, callingCode: string | null, category: string): number {
  const row = (callingCode && pricing[callingCode]) || pricing.default || DEFAULT_PRICING.default;
  return row[category] ?? row.MARKETING ?? 0;
}
