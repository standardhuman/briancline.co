/**
 * The website calculator quotes what SailorSkills Pro would bill.
 *
 * Pro finding W1-39, "quotes match the bill" (Pro commit 409f86a97, lib/pricing.ts
 * priceAsBilled): a quote is priced through the bill's own hull math. This file
 * pins the website to that math two ways:
 *
 *  1. ORACLE. A literal port of Pro's bill, written independently of the
 *     calculator: lib/hull-price.ts calculateHullTotal + resolvePricingBoatType +
 *     findGrowthRule with the seeded growth rules (lib/growth-surcharge-defaults.ts),
 *     and lib/billing.ts calculateServiceBill's running-gear reduction, anode
 *     labor and minimum floor. Every calculator path (calculateEstimate,
 *     conditionPriceRange, estimateScale) and the edge function's canonical
 *     quote must equal the oracle to the cent over a wide grid, on both sides
 *     of 2027-01-01.
 *  2. PINNED NUMBERS from Pro's own tests (scripts/pricing-scenarios.test.ts,
 *     the W1-39 commit message) and hand-worked rounding and minimum edges.
 *
 * Rates and percentages are NOT under test here; they are the website's own
 * constants (4.50 / 6.00 per ft, 25 / 25 / 50 / 10 percent, $150 minimum).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MULTIHULL_BY_HULL_TYPE_FROM,
  calculateEstimate,
  conditionPriceRange,
  estimateScale,
  lookupFouling,
} from '../src/services/lib/diving-calculator.js';
import { deriveCheckoutQuote } from '../src/services/lib/checkout-quote.js';
import { calculateCanonicalQuote } from '../supabase/functions/_shared/checkout-quote.ts';

const BEFORE = '2026-12-15';
const AFTER = '2027-01-15';

// ── Oracle: Pro's bill ──────────────────────────────────────────────────────

// lib/growth-surcharge-defaults.ts DIVE_GROWTH_SURCHARGE_RULES (first match wins).
const PRO_RULES = [
  { when: ['severe', 'heavy'], pct: 75.0 },
  { when: ['severe', 'moderate'], pct: 50.0 },
  { when: ['severe', 'minimal'], pct: 37.5 },
  { when: ['severe'], pct: 100.0 },
  { when: ['heavy', 'moderate'], pct: 37.5 },
  { when: ['heavy', 'minimal'], pct: 25.0 },
  { when: ['heavy'], pct: 50.0 },
  { when: ['moderate', 'minimal'], pct: 0.0 },
  { when: ['moderate'], pct: 0.0 },
  { when: ['minimal'], pct: 0.0 },
];
// lib/pricing.ts SEVERITY_GROWTH: the matrix code as the growth a diver records.
const PRO_SEVERITY_GROWTH = {
  MIN: { tokens: ['minimal'] },
  'M-MOD': { tokens: ['moderate', 'minimal'] },
  MOD: { tokens: ['moderate'] },
  'M-H': { tokens: ['heavy', 'moderate'] },
  H: { tokens: ['heavy'] },
  'H-S': { tokens: ['severe', 'heavy'] },
  S: { tokens: ['severe'] },
  SEV: { tokens: ['severe'], overridePct: 200 },
};
// Pro lib/hull-price.ts, same numbers the website carries.
const PRO_CONFIG = {
  baseRatePerFtCents: 450,
  oneTimeBaseRatePerFtCents: 600,
  surchargePowerboatPct: 25,
  surchargeCatamaranPct: 25,
  surchargeTrimaranPct: 50,
  propSurchargePerAdditionalPropPct: 10,
  minInvoiceCents: 15000,
};
const SEVERE_LADDER_PCT = 100;
const RUNNING_GEAR_HULL_RATE = 0.7;

function proFindGrowthRule(tokens) {
  const present = new Set(tokens.map((t) => t.toLowerCase().trim()).filter(Boolean));
  return PRO_RULES.find((rule) => rule.when.every((t) => present.has(t))) ?? null;
}

// lib/hull-price.ts resolvePricingBoatType, for the boat the order form stores.
function proResolveBoatType(boatType, hullType, ymd) {
  if (!(/^\d{4}-\d{2}-\d{2}$/.test(ymd) && ymd >= '2027-01-01')) return boatType;
  if (boatType !== 'Sail') return boatType;
  if (hullType === 'catamaran') return 'catamaran';
  if (hullType === 'trimaran') return 'trimaran';
  return boatType;
}

// lib/hull-price.ts calculateHullTotal (no rate adders), verbatim in structure.
function proHullTotal({ length, boatType, props, growth, billingPlan, rateCentsOverride, skipProps, skipGrowth }) {
  const config = PRO_CONFIG;
  const planRateCents = rateCentsOverride
    ?? (billingPlan === 'one_time' ? config.oneTimeBaseRatePerFtCents : config.baseRatePerFtCents);
  const rate = planRateCents / 100;
  const baseAmount = rate * length;
  const bt = boatType?.toLowerCase() ?? '';
  let typePct = 0;
  if (bt === 'powerboat' || bt === 'power') typePct = config.surchargePowerboatPct;
  else if (bt === 'catamaran' || bt === 'cat') typePct = config.surchargeCatamaranPct;
  else if (bt === 'trimaran' || bt === 'tri') typePct = config.surchargeTrimaranPct;
  const typeSurcharge = baseAmount * (typePct / 100);
  const propCount = props || 1;
  const propPct = config.propSurchargePerAdditionalPropPct / 100;
  const propSurcharge = !skipProps && propCount > 1 ? baseAmount * propPct * (propCount - 1) : 0;
  const subtotal = baseAmount + typeSurcharge + propSurcharge;

  const matched = !skipGrowth ? proFindGrowthRule(growth.tokens) : null;
  const ladder = skipGrowth ? 0 : matched ? matched.pct / 100 : 0;
  const overrideActive = growth.overridePct != null && !skipGrowth && matched?.pct === SEVERE_LADDER_PCT;
  const growthPercent = overrideActive
    ? Math.min(Math.max(growth.overridePct, SEVERE_LADDER_PCT), 200) / 100
    : ladder;
  const growthAmount = subtotal * growthPercent;
  return Math.round((subtotal + growthAmount) * 100) / 100;
}

/**
 * calculateServiceBill's cleaning-visit total: hull, partial-clean reduction
 * (negative cents line), anode labor, then the minimum on that service fee.
 */
function proBill({ serviceKey, length, boatType, hullType, props, severity, oneTime, anodes = 0, ymd }) {
  const billingPlan = oneTime ? 'one_time' : 'subbed';
  const resolved = proResolveBoatType(boatType === 'powerboat' ? 'Power' : 'Sail', hullType, ymd);
  const inspection = serviceKey === 'underwater_inspection';
  const hullTotal = proHullTotal({
    length,
    boatType: resolved,
    props,
    growth: PRO_SEVERITY_GROWTH[severity],
    billingPlan: inspection ? 'one_time' : billingPlan,
    rateCentsOverride: inspection ? 399 : undefined,
    skipProps: inspection,
    skipGrowth: inspection,
  });
  const reductionCents = serviceKey === 'running_gear'
    ? -Math.round(hullTotal * 100 * (1 - RUNNING_GEAR_HULL_RATE))
    : 0;
  const discounted = hullTotal + reductionCents / 100;
  const anodeLabor = serviceKey === 'underwater_inspection' ? 0 : anodes * 15;
  const serviceFee = discounted + anodeLabor;
  const minimumTopUp = serviceFee < PRO_CONFIG.minInvoiceCents / 100
    ? PRO_CONFIG.minInvoiceCents / 100 - serviceFee
    : 0;
  return Math.round((serviceFee + minimumTopUp) * 100) / 100;
}

// ── Helpers ─────────────────────────────────────────────────────────────────

const PAINT_AGES = ['<6mo', '6-12mo', '1-1.5yr', '1.5-2yr', '2+yr'];
const LAST_CLEANED = ['<2', '2-4', '5-6', '7-8', '9-12', '13-24', '24+'];
const cents = (dollars) => Math.round(dollars * 100);

function atDate(ymd) {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${ymd}T20:00:00Z`));
}

afterEach(() => {
  vi.useRealTimers();
});

const SERVER_SERVICE = {
  cleaning: 'Cleaning & Anodes',
  running_gear: 'Running Gear & Anodes',
  underwater_inspection: 'Underwater Inspection',
};

function serverQuote({ serviceKey, boatLength, boatType, hullType, frequency, propellerCount, anodeCount, paintAge, lastCleaned }, ymd) {
  const interval = frequency === 'onetime' ? 'one-time' : frequency;
  return calculateCanonicalQuote({
    service: SERVER_SERVICE[serviceKey],
    serviceInterval: serviceKey === 'underwater_inspection' ? 'one-time' : interval,
    boatLength: String(boatLength),
    serviceDetails: {
      boatLength: String(boatLength), boatType, hullType, frequency: interval,
      propellerCount: String(propellerCount), anodeCount: String(anodeCount), paintAge, lastCleaned,
    },
  }, {}, ymd);
}

// ── 1. The calculator equals the oracle ─────────────────────────────────────

describe('calculateEstimate equals the bill to the cent', () => {
  for (const ymd of [BEFORE, AFTER]) {
    for (const serviceKey of ['cleaning', 'running_gear']) {
      it(`${serviceKey}, priced ${ymd}: every length, type, hull, cadence, props, anodes and condition`, () => {
        let checked = 0;
        for (const boatLength of [10, 20, 25, 33, 35, 40, 47, 60, 100]) {
          for (const boatType of ['sailboat', 'powerboat']) {
            for (const hullType of ['monohull', 'catamaran', 'trimaran']) {
              for (const frequency of ['monthly', 'onetime']) {
                for (const propellerCount of [1, 2, 3]) {
                  for (const anodeCount of [0, 3]) {
                    for (const paintAge of PAINT_AGES) {
                      for (const lastCleaned of LAST_CLEANED) {
                        const inputs = { serviceKey, boatLength, boatType, hullType, frequency, propellerCount, anodeCount, paintAge, lastCleaned };
                        const est = calculateEstimate({ ...inputs, pricedForYmd: ymd });
                        const severity = lookupFouling(paintAge, lastCleaned).severity;
                        const expected = proBill({
                          serviceKey, length: boatLength, boatType, hullType, props: propellerCount,
                          severity, oneTime: frequency === 'onetime', anodes: anodeCount, ymd,
                        });
                        expect(cents(est.total), JSON.stringify(inputs)).toBe(cents(expected));
                        checked += 1;
                      }
                    }
                  }
                }
              }
            }
          }
        }
        expect(checked).toBe(22680);
      });
    }
  }

  it('underwater inspection: one surcharge, no props, no growth, same minimum', () => {
    for (const ymd of [BEFORE, AFTER]) {
      for (const boatLength of [12, 30, 50, 80]) {
        for (const boatType of ['sailboat', 'powerboat']) {
          for (const hullType of ['monohull', 'catamaran', 'trimaran']) {
            const est = calculateEstimate({ serviceKey: 'underwater_inspection', boatLength, boatType, hullType, pricedForYmd: ymd });
            const expected = proBill({
              serviceKey: 'underwater_inspection', length: boatLength, boatType, hullType,
              props: 1, severity: 'MIN', oneTime: true, ymd,
            });
            expect(cents(est.total), `${ymd} ${boatLength} ${boatType} ${hullType}`).toBe(cents(expected));
          }
        }
      }
    }
  });
});

describe('the live range, the scale and the checkout quote equal the bill', () => {
  for (const ymd of [BEFORE, AFTER]) {
    it(`priced ${ymd}: every tier, the prediction, and the server's canonical quote`, () => {
      atDate(ymd);
      const TIER_SEVERITY = { light: 'MIN', moderate: 'MOD', heavy: 'H', severe: 'S' };
      for (const serviceKey of ['cleaning', 'running_gear']) {
        for (const boatLength of [18, 25, 35, 42, 70]) {
          for (const boatType of ['sailboat', 'powerboat']) {
            for (const hullType of ['monohull', 'catamaran', 'trimaran']) {
              for (const frequency of ['monthly', 'onetime']) {
                for (const propellerCount of [1, 2]) {
                  for (const anodeCount of [0, 2]) {
                    const base = { serviceKey, boatLength, boatType, hullType, frequency, propellerCount, anodeCount };
                    const bill = (severity) => proBill({
                      serviceKey, length: boatLength, boatType, hullType, props: propellerCount,
                      severity, oneTime: frequency === 'onetime', anodes: anodeCount, ymd,
                    });
                    const label = JSON.stringify(base);

                    // The four condition tiers.
                    const range = conditionPriceRange({ ...base, paintAge: '', lastCleaned: '' });
                    for (const tier of range.tiers) {
                      expect(cents(tier.total), `${label} tier ${tier.key}`).toBe(cents(bill(TIER_SEVERITY[tier.key])));
                    }

                    // The scale: min is light growth, max is the Severe-Maximum ceiling with no prediction.
                    const open = estimateScale({ ...base, paintAge: '', lastCleaned: '' });
                    expect(cents(open.minPrice), `${label} min`).toBe(cents(bill('MIN')));
                    expect(cents(open.maxPrice), `${label} max`).toBe(cents(bill('SEV')));

                    // A known cell: the prediction is the bill at that cell's growth.
                    for (const [paintAge, lastCleaned] of [['2+yr', '9-12'], ['1-1.5yr', '7-8'], ['6-12mo', '5-6']]) {
                      const scale = estimateScale({ ...base, paintAge, lastCleaned });
                      const severity = lookupFouling(paintAge, lastCleaned).severity;
                      expect(cents(scale.predictedPrice), `${label} ${paintAge}/${lastCleaned}`).toBe(cents(bill(severity)));

                      // And the browser quote the checkout sends equals what the server recomputes.
                      const browser = deriveCheckoutQuote({ ...base, paintAge, lastCleaned });
                      expect(browser).toEqual({ mode: 'exact', amountCents: cents(bill(severity)) });
                      expect(serverQuote({ ...base, paintAge, lastCleaned }, ymd), `${label} server`).toEqual(browser);
                    }
                  }
                }
              }
            }
          }
        }
      }
    });
  }
});

// ── 2. Numbers worked by hand, with their source ────────────────────────────

describe('pinned bill numbers', () => {
  const POWER_40_TWIN = { serviceKey: 'cleaning', boatLength: 40, boatType: 'powerboat', hullType: 'monohull', propellerCount: 2, anodeCount: 0 };

  it('growth is charged on base + boat-type + propeller surcharges, not on the bare base', () => {
    // Pro W1-39 commit message: 40 ft twin-prop powerboat, heavy growth. The site
    // used to quote $444 (240 + 60 + 24 + 120) and the bill is $486 (324 x 1.5).
    const heavy = calculateEstimate({ ...POWER_40_TWIN, frequency: 'onetime', paintAge: '1-1.5yr', lastCleaned: '9-12', pricedForYmd: AFTER });
    expect(lookupFouling('1-1.5yr', '9-12').severity).toBe('H');
    expect(heavy.total).toBe(486);
    // Pro scripts/pricing-scenarios.test.ts: recurring, heavy: 243 x 1.5 = 364.50.
    const recurring = calculateEstimate({ ...POWER_40_TWIN, frequency: 'monthly', paintAge: '1-1.5yr', lastCleaned: '9-12', pricedForYmd: AFTER });
    expect(recurring.total).toBe(364.5);
  });

  it('a power catamaran or trimaran pays the powerboat surcharge once', () => {
    const args = { serviceKey: 'cleaning', boatLength: 40, boatType: 'powerboat', frequency: 'monthly', paintAge: '<6mo', lastCleaned: '<2' };
    // 40 x 4.50 = 180; +25% = 225. Not 270 (+50%) and not 315 (+75%).
    for (const ymd of [BEFORE, AFTER]) {
      expect(calculateEstimate({ ...args, hullType: 'monohull', pricedForYmd: ymd }).total).toBe(225);
      expect(calculateEstimate({ ...args, hullType: 'catamaran', pricedForYmd: ymd }).total).toBe(225);
      expect(calculateEstimate({ ...args, hullType: 'trimaran', pricedForYmd: ymd }).total).toBe(225);
    }
  });

  it('a sail multihull is surcharged only from 2027-01-01', () => {
    expect(MULTIHULL_BY_HULL_TYPE_FROM).toBe('2027-01-01');
    const args = { serviceKey: 'cleaning', boatLength: 40, boatType: 'sailboat', frequency: 'monthly', paintAge: '<6mo', lastCleaned: '<2' };
    // 180 base. Cat +25% = 225, tri +50% = 270, once the date is reached.
    expect(calculateEstimate({ ...args, hullType: 'catamaran', pricedForYmd: '2026-12-31' }).total).toBe(180);
    expect(calculateEstimate({ ...args, hullType: 'catamaran', pricedForYmd: '2027-01-01' }).total).toBe(225);
    expect(calculateEstimate({ ...args, hullType: 'trimaran', pricedForYmd: '2026-12-31' }).total).toBe(180);
    expect(calculateEstimate({ ...args, hullType: 'trimaran', pricedForYmd: '2027-01-01' }).total).toBe(270);
    // A missing or malformed date is the customer-favourable side, as in the bill.
    expect(calculateEstimate({ ...args, hullType: 'trimaran', pricedForYmd: 'soon' }).total).toBe(180);
  });

  it('with no date given the calculator prices on the Pacific calendar day', () => {
    const args = { serviceKey: 'cleaning', boatLength: 40, boatType: 'sailboat', hullType: 'catamaran', frequency: 'monthly', paintAge: '<6mo', lastCleaned: '<2' };
    // 2027-01-01 07:59Z is still Dec 31 in Pacific time (UTC-8); 08:00Z is Jan 1.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-01T07:59:00Z'));
    expect(calculateEstimate(args).total).toBe(180);
    vi.setSystemTime(new Date('2027-01-01T08:00:00Z'));
    expect(calculateEstimate(args).total).toBe(225);
  });

  it('rounds the hull to the cent, half a cent up', () => {
    // 25 ft powerboat at $4.50: 112.50 + 28.125 = 140.625 hull before growth.
    const power25 = { serviceKey: 'cleaning', boatLength: 25, boatType: 'powerboat', hullType: 'monohull', frequency: 'monthly' };
    // Severe-Maximum (+200%): 140.625 x 3 = 421.875 -> $421.88.
    expect(calculateEstimate({ ...power25, paintAge: '2+yr', lastCleaned: '9-12' }).total).toBe(421.88);
    // 35 ft sailboat, Moderate-Heavy (+37.5%): 157.50 x 1.375 = 216.5625 -> $216.56.
    const mh = calculateEstimate({ serviceKey: 'cleaning', boatLength: 35, frequency: 'monthly', paintAge: '2+yr', lastCleaned: '<2' });
    expect(mh.fouling.severity).toBe('M-H');
    expect(mh.total).toBe(216.56);
    // Heavy-Severe (+75%): 157.50 x 1.75 = 275.625 -> $275.63.
    const hs = calculateEstimate({ serviceKey: 'cleaning', boatLength: 35, frequency: 'monthly', paintAge: '2+yr', lastCleaned: '7-8' });
    expect(hs.fouling.severity).toBe('H-S');
    expect(hs.total).toBe(275.63);
  });

  it('the itemized rows add up to the subtotal to the cent', () => {
    for (const serviceKey of ['cleaning', 'running_gear']) {
      for (const boatLength of [25, 33, 35, 47]) {
        for (const [boatType, hullType] of [['powerboat', 'monohull'], ['sailboat', 'trimaran'], ['sailboat', 'catamaran']]) {
          for (const [paintAge, lastCleaned] of [['2+yr', '<2'], ['2+yr', '7-8'], ['2+yr', '9-12'], ['<6mo', '<2']]) {
            const est = calculateEstimate({
              serviceKey, boatLength, boatType, hullType, frequency: 'monthly',
              propellerCount: 3, anodeCount: 2, paintAge, lastCleaned, pricedForYmd: AFTER,
            });
            const rows = est.items.reduce((sum, item) => sum + Math.round(item.amount * 100), 0);
            expect(rows).toBe(Math.round(est.subtotal * 100));
          }
        }
      }
    }
  });

  it('the minimum floors the service fee; a fee at or above it is not floored', () => {
    // 20 ft sailboat, recurring: 20 x 4.50 = 90 -> floor 150.
    const floored = calculateEstimate({ serviceKey: 'cleaning', boatLength: 20, frequency: 'monthly', paintAge: '<6mo', lastCleaned: '<2' });
    expect(floored.total).toBe(150);
    expect(floored.minimumApplied).toBe(true);
    // Heavy growth on 20 ft: 90 x 1.5 = 135, still below 150.
    expect(calculateEstimate({ serviceKey: 'cleaning', boatLength: 20, frequency: 'monthly', paintAge: '1-1.5yr', lastCleaned: '9-12' }).total).toBe(150);
    // Severe (+100%) on 20 ft: 90 x 2 = 180, above the floor.
    const severe = calculateEstimate({ serviceKey: 'cleaning', boatLength: 20, frequency: 'monthly', paintAge: '1.5-2yr', lastCleaned: '13-24' });
    expect(severe.fouling.severity).toBe('S');
    expect(severe.total).toBe(180);
    expect(severe.minimumApplied).toBe(false);
    // Exactly $150: 25 ft one-time sailboat is 25 x 6 = 150, not "applied".
    const exact = calculateEstimate({ serviceKey: 'cleaning', boatLength: 25, frequency: 'onetime', paintAge: '<6mo', lastCleaned: '<2' });
    expect(exact.total).toBe(150);
    expect(exact.minimumApplied).toBe(false);
  });

  it('running gear: cent-rounded reduction off the full hull, anode labor inside the minimum', () => {
    // 35 ft sailboat, Moderate-Heavy: hull 216.56. Reduction round(21656 x 0.3) = 6497 cents.
    // 216.56 - 64.97 = $151.59.
    const rg = calculateEstimate({ serviceKey: 'running_gear', boatLength: 35, frequency: 'monthly', paintAge: '2+yr', lastCleaned: '<2' });
    expect(rg.total).toBe(151.59);
    expect(rg.items.find((i) => i.label === 'Running gear only').amount).toBe(-64.97);
    // Anode labor is added at full price: + 2 x $15 = $181.59.
    const withAnodes = calculateEstimate({ serviceKey: 'running_gear', boatLength: 35, frequency: 'monthly', paintAge: '2+yr', lastCleaned: '<2', anodeCount: 2 });
    expect(withAnodes.total).toBe(181.59);
    // 12 ft sailboat: 0.70 x 54 = 37.80, + 2 anodes = 67.80, below the floor -> $150.
    expect(calculateEstimate({ serviceKey: 'running_gear', boatLength: 12, frequency: 'monthly', paintAge: '<6mo', lastCleaned: '<2', anodeCount: 2 }).total).toBe(150);
  });

  it('keeps every rate and percentage as it was', () => {
    // 35 ft sailboat monohull, light growth: 35 x 4.50 and 35 x 6.00.
    expect(calculateEstimate({ serviceKey: 'cleaning', boatLength: 35, frequency: 'monthly', paintAge: '<6mo', lastCleaned: '<2' }).total).toBe(157.5);
    expect(calculateEstimate({ serviceKey: 'cleaning', boatLength: 35, frequency: 'onetime', paintAge: '<6mo', lastCleaned: '<2' }).total).toBe(210);
    // +10% per extra propeller, powerboat +25%, trimaran +50% (dated), cat +25% (dated).
    expect(calculateEstimate({ serviceKey: 'cleaning', boatLength: 40, boatType: 'powerboat', propellerCount: 3, frequency: 'monthly', paintAge: '<6mo', lastCleaned: '<2' }).total).toBe(261);
    expect(calculateEstimate({ serviceKey: 'cleaning', boatLength: 40, boatType: 'sailboat', hullType: 'trimaran', frequency: 'monthly', paintAge: '<6mo', lastCleaned: '<2', pricedForYmd: AFTER }).total).toBe(270);
  });
});
