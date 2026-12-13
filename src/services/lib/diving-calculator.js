/**
 * Diving calculator - ported from sailorskills-estimator
 * Supports all 6 service types with correct pricing logic.
 */

// ── Service Definitions ──
export const SERVICES = {
  cleaning: {
    key: "cleaning",
    name: "Cleaning & Anodes",
    type: "per_foot",
    description: "Hull cleaning with anode inspection.",
  },
  running_gear: {
    key: "running_gear",
    name: "Running Gear & Anodes",
    type: "per_foot",
    description: "Props, shafts, struts and trim tabs cleaned, anodes serviced, thru-hulls checked. No broad hull clean.",
  },
  underwater_inspection: {
    key: "underwater_inspection",
    name: "Underwater Inspection",
    type: "per_foot",
    description: "Video documentation for insurance, surveys, or damage assessment.",
  },
  item_recovery: {
    key: "item_recovery",
    name: "Item Recovery",
    type: "flat",
    description: "Basic recovery of a lost item such as a phone or tool, from $149. Up to 45 min search. Very small items (rings, watches), very large items, or multiple items are quoted by the job.",
  },
  propeller_service: {
    key: "propeller_service",
    name: "Propeller Service",
    type: "flat",
    description: "Professional propeller removal or installation.",
  },
  anodes_only: {
    key: "anodes_only",
    name: "Anodes Only",
    type: "flat",
    description: "Anode inspection and replacement only.",
  },
};

// ── Rates (legacy export) ──
const RATES = {
  recurring: 4.50,
  onetime: 6.00,
  inspection: 3.99,
  itemRecovery: 149,
  propellerService: 349,
  minimum: 150.00,
  anode: 15.00,
};

const SURCHARGES = {
  powerboat: 0.25,
  catamaran: 0.25,
  trimaran: 0.50,
};

// Running gear skips the broad hull, so it bills 70% of the comparable
// full-clean charge. The reduction applies to the hull rate, its boat-type /
// hull-type / propeller surcharges, and the growth surcharge. Anode
// installation is pass-through labor: never discounted, added after the
// multiplier, and still counted toward the minimum service charge (the same
// composition "Cleaning & Anodes" and "Anodes Only" use). This MUST stay in
// lockstep with RUNNING_GEAR_MULTIPLIER in
// supabase/functions/_shared/checkout-quote.ts — the edge function recomputes
// the canonical quote and rejects any submission that disagrees.
const RUNNING_GEAR_MULTIPLIER = 0.70;

/** Services priced off the per-foot cleaning ladder (rate, surcharges, growth
 *  matrix, cadence, anodes). Running gear is a discounted member of this family,
 *  not a separate rate card. */
function isCleaningFamily(serviceKey) {
  return serviceKey === "cleaning" || serviceKey === "running_gear";
}

// ── Which input cards to show per service ──
export const SERVICE_VISIBILITY = {
  cleaning:              { boatLength: true, boatType: true, frequency: true, propellers: true, paintAge: true, lastCleaned: true, anodes: true },
  running_gear:          { boatLength: true, boatType: true, frequency: true, propellers: true, paintAge: true, lastCleaned: true, anodes: true },
  underwater_inspection: { boatLength: true, boatType: true, frequency: false, propellers: false, paintAge: false, lastCleaned: false, anodes: false },
  item_recovery:         { boatLength: false, boatType: false, frequency: false, propellers: false, paintAge: false, lastCleaned: false, anodes: false },
  propeller_service:     { boatLength: false, boatType: false, frequency: false, propellers: true, paintAge: false, lastCleaned: false, anodes: false },
  anodes_only:           { boatLength: false, boatType: false, frequency: false, propellers: false, paintAge: false, lastCleaned: false, anodes: true },
};

// ── Hull fouling matrix (v2.0) ──
const SEVERITY = {
  "MIN":   { label: "Minimal",          surcharge: 0 },
  "M-MOD": { label: "Minimal-Moderate", surcharge: 0 },
  "MOD":   { label: "Moderate",         surcharge: 0 },
  "M-H":   { label: "Moderate-Heavy",   surcharge: 0.375 },
  "H":     { label: "Heavy",            surcharge: 0.50 },
  "H-S":   { label: "Heavy-Severe",     surcharge: 0.75 },
  "S":     { label: "Severe",           surcharge: 1.00 },
  "SEV":   { label: "Severe (Maximum)", surcharge: 2.00 },
};

const PAINT_COLS = ["<6mo", "6-12mo", "1-1.5yr", "1.5-2yr", "2+yr"];

const MATRIX = {
  "<2":    ["MIN",  "MIN",   "MIN",  "MOD",  "M-H"],
  "2-4":   ["MIN",  "M-MOD", "M-MOD","MOD",  "M-H"],
  "5-6":   ["MOD",  "MOD",   "MOD",  "M-H",  "H"],
  "7-8":   [null,   "M-H",   "M-H",  "H",    "H-S"],
  "9-12":  [null,   null,    "H",    "H-S",  "SEV"],
  "13-24": [null,   null,    "H-S",  "S",    "SEV"],
  "24+":   [null,   null,    null,   "S",    "SEV"],
};

export function lookupFouling(paintAge, lastCleaned) {
  const colIdx = PAINT_COLS.indexOf(paintAge);
  if (colIdx === -1) return { severity: "SEV", ...SEVERITY.SEV };
  const row = MATRIX[lastCleaned];
  if (!row) return { severity: "SEV", ...SEVERITY.SEV };
  let code = row[colIdx];
  if (code === null) {
    for (let i = colIdx + 1; i < row.length; i++) {
      if (row[i] !== null) {
        return { severity: row[i], ...SEVERITY[row[i]] };
      }
    }
    return { severity: "SEV", ...SEVERITY.SEV };
  }
  return { severity: code, ...(SEVERITY[code] || SEVERITY.SEV) };
}

/**
 * Customer-facing condition options, shared by the /hull-cleaning estimator
 * (Diving.jsx) and the /hull-cleaning/order form (DivingOrder.jsx) so the two
 * surfaces can NEVER drift. `value`s are exactly the matrix column codes
 * (PAINT_COLS) and row codes (MATRIX keys) that lookupFouling expects — an
 * option whose value isn't a real cell would silently fall through to no
 * prediction (see estimateScale / conditionPriceRange). A "Not sure" choice is
 * NOT an option here: callers represent "unknown" as an empty value ("") and
 * omit it from the matrix lookup, which yields the markerless full-span scale
 * (#17). The estimate-scale/conditions-range tests assert these stay aligned
 * with PAINT_COLS / MATRIX.
 */
export const PAINT_AGE_OPTIONS = [
  { value: "<6mo", label: "< 6 months", desc: "Fresh paint" },
  { value: "6-12mo", label: "6–12 months" },
  { value: "1-1.5yr", label: "1–1.5 years" },
  { value: "1.5-2yr", label: "1.5–2 years" },
  { value: "2+yr", label: "2+ years" },
];

export const LAST_CLEANED_OPTIONS = [
  { value: "<2", label: "< 2 months" },
  { value: "2-4", label: "2–4 months" },
  { value: "5-6", label: "5–6 months" },
  { value: "7-8", label: "7–8 months" },
  { value: "9-12", label: "9–12 months" },
  { value: "13-24", label: "1–2 years" },
  { value: "24+", label: "2+ years" },
];

// ── Pricing AS BILLED ──
// The hull math below is SailorSkills Pro's own bill, ported from
// lib/hull-price.ts calculateHullTotal and lib/billing.ts calculateServiceBill
// (the "quotes match the bill" change, Pro W1-39, commit 409f86a97). A quote
// here must equal what the visit would bill, so:
//   1. ONE boat-type surcharge per boat, never two. Powerboat wins, otherwise
//      a multihull hull type. A power catamaran pays +25%, not +50%.
//   2. A SAIL multihull is surcharged only for a price dated on or after
//      MULTIHULL_BY_HULL_TYPE_FROM. Before it, hull type is ignored (Pro:
//      pricesByHullType / resolvePricingBoatType).
//   3. Boat-type and extra-propeller surcharges are percentages of the base.
//   4. Growth is a percentage of base + those surcharges (not of the bare
//      base).
//   5. The hull total is rounded to the cent. Running gear's reduction is a
//      separate cent-rounded amount; anode labor is added at full price; the
//      minimum floors that service fee.
// Rates and percentages are unchanged. Only the composition is the bill's.
// supabase/functions/_shared/checkout-quote.ts MUST stay identical.

/** First priced date on which a sail boat's hull_type (cat / tri) surcharges.
 *  Mirrors Pro lib/hull-price.ts MULTIHULL_BY_HULL_TYPE_FROM. Delete with Pro's. */
export const MULTIHULL_BY_HULL_TYPE_FROM = "2027-01-01";

/** The business calendar the bill uses (Pro lib/dates.ts OPERATOR_TIME_ZONE). */
const BILLING_TIME_ZONE = "America/Los_Angeles";

/** Today as YYYY-MM-DD on the billing calendar. */
export function billingTodayYmd(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: BILLING_TIME_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

/** True when a price dated `ymd` is priced by hull type (a bad date is not). */
export function pricesByHullType(ymd) {
  const d = typeof ymd === "string" ? ymd.slice(0, 10) : "";
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= MULTIHULL_BY_HULL_TYPE_FROM;
}

/** The one boat-type surcharge the bill charges, or null. */
export function boatTypeSurcharge(boatType, hullType, ymd) {
  if (boatType === "powerboat") return { key: "powerboat", label: "Powerboat surcharge", pct: SURCHARGES.powerboat };
  if (boatType !== "sailboat" || !pricesByHullType(ymd)) return null;
  if (hullType === "catamaran") return { key: "catamaran", label: "Catamaran surcharge", pct: SURCHARGES.catamaran };
  if (hullType === "trimaran") return { key: "trimaran", label: "Trimaran surcharge", pct: SURCHARGES.trimaran };
  return null;
}

const roundCents = (n) => Math.round(n * 100) / 100;

/**
 * One per-foot service priced as the bill prices it, at a given growth
 * fraction (0.5 = +50%). Growth only applies to the cleaning family.
 */
function priceAsBilled({
  serviceKey, rate, boatLength, boatType, hullType, propellerCount,
  growth, anodeCount, pricedForYmd,
}) {
  const cleaningFamily = isCleaningFamily(serviceKey);
  const base = rate * boatLength;
  const type = boatTypeSurcharge(boatType, hullType, pricedForYmd);
  const typeAmount = type ? base * type.pct : 0;
  const props = propellerCount || 1;
  const extraProps = cleaningFamily && props > 1 ? props - 1 : 0;
  const propAmount = extraProps > 0 ? base * 0.1 * extraProps : 0;
  const subtotalBeforeGrowth = base + typeAmount + propAmount;
  const growthPct = cleaningFamily ? growth : 0;
  const growthAmount = subtotalBeforeGrowth * growthPct;
  const hullTotal = roundCents(subtotalBeforeGrowth + growthAmount);

  const reductionCents = serviceKey === "running_gear"
    ? Math.round(hullTotal * 100 * (1 - RUNNING_GEAR_MULTIPLIER))
    : 0;
  const discountedHull = hullTotal - reductionCents / 100;
  const anodeCost = cleaningFamily && anodeCount > 0 ? anodeCount * RATES.anode : 0;
  const serviceFee = discountedHull + anodeCost;
  const minimumApplied = serviceFee > 0 && serviceFee < RATES.minimum;
  const total = minimumApplied ? RATES.minimum : roundCents(serviceFee);

  return {
    base, type, typeAmount, extraProps, propAmount, growthPct, hullTotal,
    reductionCents, anodeCost, subtotal: roundCents(serviceFee), minimumApplied, total,
  };
}

// ── Main calculator ──
export function calculateEstimate({
  serviceKey = "cleaning",
  boatLength = 35,
  boatType = "sailboat",
  hullType = "monohull",
  frequency = "monthly",
  propellerCount = 1,
  paintAge = "<6mo",
  lastCleaned = "<2",
  anodeCount = 0,
  pricedForYmd = billingTodayYmd(),
}) {
  const service = SERVICES[serviceKey];
  if (!service) return { items: [], subtotal: 0, total: 0, minimumApplied: false, rate: 0, isOneTime: true, fouling: null };

  // ── Flat-rate services ──
  if (serviceKey === "item_recovery") {
    return {
      items: [{ label: "Item Recovery", detail: "Basic recovery", amount: RATES.itemRecovery }],
      subtotal: RATES.itemRecovery,
      total: RATES.itemRecovery,
      minimumApplied: false,
      rate: RATES.itemRecovery,
      isOneTime: true,
      // $149 is the starting price; harder recoveries are quoted by the job.
      startingPrice: true,
      fouling: null,
    };
  }

  if (serviceKey === "propeller_service") {
    const count = Math.max(1, propellerCount);
    const total = 349 * count;
    return {
      items: [{ label: "Propeller Service", detail: `${count} × $349`, amount: total }],
      subtotal: total,
      total,
      minimumApplied: false,
      rate: 349,
      isOneTime: true,
      fouling: null,
    };
  }

  if (serviceKey === "anodes_only") {
    const count = Math.max(0, anodeCount);
    const anodeCost = count * 15;
    const total = Math.max(RATES.minimum, anodeCost);
    const items = [];
    if (count > 0) {
      items.push({ label: "Anode installation", detail: `${count} × $15`, amount: anodeCost });
    }
    const minimumApplied = anodeCost < RATES.minimum;
    if (minimumApplied) {
      items.push({ label: "Minimum service charge", detail: "", amount: RATES.minimum });
    }
    return {
      items,
      subtotal: anodeCost || 149,
      total,
      minimumApplied,
      rate: 15,
      isOneTime: true,
      fouling: null,
    };
  }

  // ── Per-foot services (cleaning, running gear, inspection) ──
  const cleaningFamily = isCleaningFamily(serviceKey);
  const isOneTime = serviceKey === "underwater_inspection" || frequency === "onetime";
  let rate;
  if (serviceKey === "underwater_inspection") rate = RATES.inspection;
  else if (frequency === "onetime") rate = RATES.onetime;
  else rate = RATES.recurring;

  // Predicted growth for cleaning-family services (the matrix cell).
  const fouling = cleaningFamily ? lookupFouling(paintAge, lastCleaned) : null;
  const priced = priceAsBilled({
    serviceKey, rate, boatLength, boatType, hullType, propellerCount,
    growth: fouling ? fouling.surcharge : 0, anodeCount, pricedForYmd,
  });

  // Itemized rows sum to the subtotal to the cent. Each hull row is rounded to
  // the cent and growth takes the remainder of the hull total, so a cent of
  // rounding never leaves the rows short of the bill.
  const cents = (n) => Math.round(n * 100);
  const items = [];
  const baseCents = cents(priced.base);
  items.push({
    label: "Base rate",
    detail: `$${rate}/ft × ${boatLength}ft`,
    amount: baseCents / 100,
  });
  let hullRowsCents = baseCents;
  if (priced.type) {
    const c = cents(priced.typeAmount);
    hullRowsCents += c;
    items.push({
      label: priced.type.label,
      detail: `+${(priced.type.pct * 100).toFixed(0)}%`,
      amount: c / 100,
    });
  }
  if (priced.extraProps > 0) {
    const c = cents(priced.propAmount);
    hullRowsCents += c;
    items.push({
      label: `Additional propeller${priced.extraProps > 1 ? "s" : ""}`,
      detail: `+${(priced.extraProps * 10).toFixed(0)}%`,
      amount: c / 100,
    });
  }
  if (fouling && fouling.surcharge > 0) {
    items.push({
      label: `Est. growth (${fouling.label})`,
      detail: `+${(fouling.surcharge * 100).toFixed(0)}%`,
      amount: (cents(priced.hullTotal) - hullRowsCents) / 100,
    });
  }

  // Running gear skips the broad hull: the hull lines above stay at FULL price
  // and the reduction is its own negative line (the bill's runningGearAdjustment).
  if (priced.reductionCents > 0) {
    items.push({
      label: "Running gear only",
      detail: `${((1 - RUNNING_GEAR_MULTIPLIER) * 100).toFixed(0)}% off the full-clean rate`,
      amount: -priced.reductionCents / 100,
    });
  }
  if (priced.anodeCost > 0) {
    items.push({
      label: "Anode installation",
      detail: `${anodeCount} × $${RATES.anode}`,
      amount: priced.anodeCost,
    });
  }

  return {
    items,
    subtotal: priced.subtotal,
    total: priced.total,
    minimumApplied: priced.minimumApplied,
    rate,
    isOneTime,
    fouling,
    hullTotal: priced.hullTotal,
    anodeCost: priced.anodeCost,
  };
}

// ── Public-facing hull-condition tiers ─────────────────────────────────────
// The internal fouling matrix has eight severity codes with fine-grained
// surcharges. For customer-facing display we collapse them onto four plain
// tiers a boat owner can reason about. Light and Moderate are both 0% growth
// (they price identically) and are shown together as "Light–Moderate". These
// surcharges are a strict subset of the SEVERITY table above — no new rates.
export const CONDITION_TIERS = [
  { key: "light",    label: "Light",    surcharge: 0 },
  { key: "moderate", label: "Moderate", surcharge: 0 },
  { key: "heavy",    label: "Heavy",    surcharge: 0.50 },
  { key: "severe",   label: "Severe",   surcharge: 1.00 },
];

// Which display tier a predicted matrix severity lands in. The in-between
// matrix codes (M-H 37.5%, H-S 75%, and the rare Severe-Maximum 200%) round to
// the nearest plain tier so we can point the customer at one expected condition.
const SEVERITY_TO_TIER = {
  "MIN": 0, "M-MOD": 1, "MOD": 1, "M-H": 2, "H": 2, "H-S": 3, "S": 3, "SEV": 3,
};

/**
 * Build the conditions-based price range for a hull cleaning. Returns null for
 * any non-cleaning service (nothing else carries a growth surcharge) or an
 * unusable boat length. The math mirrors calculateEstimate exactly: growth is
 * the only axis that varies, applied as a percentage of the base rate on top of
 * the fixed base + boat-type/prop/anode charges. No new rates are introduced.
 *
 * When paintAge/lastCleaned identify a matrix cell, `predictedTier` is the
 * expected condition and rangeLow/rangeHigh span that tier ± one tier. When
 * they don't (e.g. an organic visitor with no condition inputs), there is no
 * prediction and the range spans the full Light–Severe ladder.
 */
export function conditionPriceRange({
  serviceKey = "cleaning",
  boatLength = 35,
  boatType = "sailboat",
  hullType = "monohull",
  frequency = "monthly",
  propellerCount = 1,
  paintAge = "<6mo",
  lastCleaned = "<2",
  anodeCount = 0,
  pricedForYmd = billingTodayYmd(),
} = {}) {
  if (!isCleaningFamily(serviceKey)) return null;

  const len = parseInt(boatLength, 10);
  if (!len || len < 1) return null;

  // Everything except growth, computed once by forcing the cleanest matrix cell
  // (Minimal = 0% growth). `base` is the amount the growth percentage applies to.
  const clean = calculateEstimate({
    serviceKey, boatLength: len, boatType, hullType, frequency,
    propellerCount, paintAge: "<6mo", lastCleaned: "<2", anodeCount, pricedForYmd,
  });
  // The bill's price for this boat at any growth fraction (growth applies to
  // the base plus the boat-type and propeller surcharges).
  const totalAt = (growth) => priceAsBilled({
    serviceKey, rate: clean.rate, boatLength: len, boatType, hullType,
    propellerCount, growth, anodeCount, pricedForYmd,
  });

  const tiers = CONDITION_TIERS.map((tier) => {
    const priced = totalAt(tier.surcharge);
    return {
      key: tier.key,
      label: tier.label,
      surcharge: tier.surcharge,
      total: priced.total,
      minimumApplied: priced.minimumApplied,
    };
  });

  const hasPrediction =
    PAINT_COLS.includes(paintAge) &&
    Object.prototype.hasOwnProperty.call(MATRIX, lastCleaned);
  const fouling = hasPrediction ? lookupFouling(paintAge, lastCleaned) : null;
  const predictedIndex = hasPrediction ? (SEVERITY_TO_TIER[fouling.severity] ?? 1) : null;

  const lowIndex = predictedIndex == null ? 0 : Math.max(0, predictedIndex - 1);
  const highIndex = predictedIndex == null
    ? CONDITION_TIERS.length - 1
    : Math.min(CONDITION_TIERS.length - 1, predictedIndex + 1);

  return {
    tiers,
    isOneTime: clean.isOneTime,
    hasPrediction,
    fouling,
    predictedIndex,
    predictedTier: predictedIndex == null ? null : tiers[predictedIndex],
    lowIndex,
    highIndex,
    rangeLow: tiers[lowIndex].total,
    rangeHigh: tiers[highIndex].total,
  };
}

// ── Estimate SCALE — the graphical min → worst-case bar with our prediction ──
// Ported (not imported) from SailorSkills Pro's lib/pricing.ts
// `calculateEstimateRange` (PR #410) so the customer-facing order page shows the
// same range narrative the field-capture flow texted them. The three points are
// fractions of the base rate applied on top of the fixed base + boat-type / prop
// / anode charges, floored at the minimum. No new rates — every fraction comes
// from the SEVERITY table above.
//
//   • min  = light growth (0% surcharge) — a boat cleaned now bills the floor.
//   • mark = OUR prediction = the matrix severity for paint × last-cleaned.
//            Unknown conditions ⇒ NO prediction and NO marker (predictedSurcharge
//            / predictedPrice / markerFraction are null). "We don't know" is never
//            rendered as a worst-case guess — this mirrors SailorSkills Pro's #415
//            rule (lib/pricing.ts calculateEstimateRange): no matrix cell ⇒ no
//            marker. The bar still spans the full Light–Severe range so it stays
//            honest; it just has nothing marked on it.
//   • max  = one matrix-severity step ABOVE the prediction (SEV 200% caps it);
//            with no prediction the ceiling is SEV (the full span). Better data
//            lowers the prediction, which lowers the ceiling, so the range NARROWS
//            with information; it never collapses (except when the minimum floor
//            pins both ends).

/** Ascending distinct growth-surcharge fractions the fouling matrix can yield
 *  (0 … SEV 2.0). Derived from SEVERITY so it can never drift from the matrix. */
export const SEVERITY_LADDER = Array.from(
  new Set(Object.values(SEVERITY).map((s) => s.surcharge))
).sort((a, b) => a - b);

/** The worst-case fraction one matrix-severity step above `surcharge` (the top
 *  of the ladder — SEV 2.0 — is returned when nothing is higher). */
export function nextSeverityStep(surcharge) {
  for (const step of SEVERITY_LADDER) {
    if (step > surcharge) return step;
  }
  return SEVERITY_LADDER[SEVERITY_LADDER.length - 1];
}

/** The severity label for a growth surcharge. Snaps to the nearest ladder step
 *  at or below `surcharge` (so an off-ladder value still names a real matrix
 *  severity), then returns the first SEVERITY entry at that step in matrix
 *  order — so the shared-0 cells resolve to "Minimal", not the M-MOD/MOD ones. */
export function growthLabelForSurcharge(surcharge) {
  let step = SEVERITY_LADDER[0];
  for (const s of SEVERITY_LADDER) {
    if (s <= surcharge) step = s;
    else break;
  }
  const match = Object.values(SEVERITY).find((sev) => sev.surcharge === step);
  return match ? match.label : SEVERITY.MIN.label;
}

/**
 * Build the min → predicted → worst-case scale for a hull cleaning. Returns null
 * for any non-cleaning service or an unusable boat length. Growth is the only
 * axis that varies; the base + boat-type / prop / anode charges are computed once
 * at the cleanest matrix cell (0% growth) and reused, so this can never disagree
 * with calculateEstimate at the same growth fraction.
 *
 * When paintAge/lastCleaned identify a matrix cell, `predictedSurcharge` is that
 * cell's severity and the marker sits proportionally between min and max. Without
 * them (organic visitor, or paint/cleaning captured as "unknown") `hasPrediction`
 * is false and there is NO prediction: `predictedSurcharge`, `predictedPrice`, and
 * `markerFraction` are all null, so the bar renders as a bare min→max span with no
 * marker (the ceiling is still SEV). This mirrors SailorSkills Pro's #415 rule —
 * unknown conditions never conjure a worst-case marker. A caller that has a
 * separately-quoted number (the `estimate` URL param) can still mark that value;
 * the local prediction just isn't invented from nothing.
 */
export function estimateScale({
  serviceKey = "cleaning",
  boatLength = 35,
  boatType = "sailboat",
  hullType = "monohull",
  frequency = "monthly",
  propellerCount = 1,
  paintAge = "<6mo",
  lastCleaned = "<2",
  anodeCount = 0,
  pricedForYmd = billingTodayYmd(),
} = {}) {
  if (!isCleaningFamily(serviceKey)) return null;

  const len = parseInt(boatLength, 10);
  if (!len || len < 1) return null;

  // Everything except growth, at the cleanest matrix cell (Minimal = 0% growth).
  // `base` is the amount each growth fraction multiplies; `fixedNoGrowth` is the
  // full-price hull portion the growth dollars stack onto BEFORE the running-gear
  // reduction, with the undiscounted anode fees added after it.
  const clean = calculateEstimate({
    serviceKey, boatLength: len, boatType, hullType, frequency,
    propellerCount, paintAge: "<6mo", lastCleaned: "<2", anodeCount, pricedForYmd,
  });
  // The bill's price for this boat at any growth fraction (growth applies to
  // the base plus the boat-type and propeller surcharges).
  const totalAt = (growth) => priceAsBilled({
    serviceKey, rate: clean.rate, boatLength: len, boatType, hullType,
    propellerCount, growth, anodeCount, pricedForYmd,
  });

  const hasPrediction =
    PAINT_COLS.includes(paintAge) &&
    Object.prototype.hasOwnProperty.call(MATRIX, lastCleaned);
  const fouling = hasPrediction ? lookupFouling(paintAge, lastCleaned) : null;

  const minSurcharge = 0; // light — always the low end
  // Unknown conditions ⇒ NO prediction and NO marker (see the doc + Pro's #415).
  // The ceiling is still SEV so the span stays honest, but nothing is marked.
  const SEV_SURCHARGE = SEVERITY_LADDER[SEVERITY_LADDER.length - 1]; // 2.0
  const predictedSurcharge = hasPrediction ? fouling.surcharge : null;
  const maxSurcharge = hasPrediction
    ? Math.max(nextSeverityStep(predictedSurcharge), predictedSurcharge)
    : SEV_SURCHARGE;

  const priceAt = (frac) => totalAt(frac).total;
  const minPrice = priceAt(minSurcharge);
  const maxPrice = priceAt(maxSurcharge);
  const predictedPrice = hasPrediction ? priceAt(predictedSurcharge) : null;
  const span = maxPrice - minPrice;

  return {
    isOneTime: clean.isOneTime,
    hasPrediction,
    fouling,
    minSurcharge,
    predictedSurcharge, // null when no prediction
    maxSurcharge,
    // The actual severity tier the ceiling names — one step above the prediction
    // (the narrowing), or SEV when there's no prediction. Lets the scale label the
    // right endpoint honestly instead of always saying "severe".
    maxLabel: growthLabelForSurcharge(maxSurcharge),
    minPrice,
    predictedPrice, // null when no prediction
    maxPrice,
    // Marker position 0..1 along [minPrice, maxPrice] for the scale bar; null when
    // there's no prediction so nothing renders a marker from it.
    markerFraction:
      hasPrediction && span > 0
        ? Math.min(1, Math.max(0, (predictedPrice - minPrice) / span))
        : null,
    single: minPrice === maxPrice,
  };
}

/**
 * Collapse the four condition tiers into display rows, merging adjacent tiers
 * that share a surcharge (Light + Moderate, both 0%) into one labeled row so
 * the customer never sees two identically-priced rows. Returns rows in
 * ascending price, each carrying the tier keys it represents.
 */
export function conditionDisplayRows(tiers) {
  const rows = [];
  for (const tier of tiers) {
    const last = rows[rows.length - 1];
    if (last && last.surcharge === tier.surcharge) {
      last.keys.push(tier.key);
      last.labelHigh = tier.label;
    } else {
      rows.push({
        keys: [tier.key],
        labelLow: tier.label,
        labelHigh: tier.label,
        surcharge: tier.surcharge,
        total: tier.total,
        minimumApplied: tier.minimumApplied,
      });
    }
  }
  return rows.map((r) => ({
    keys: r.keys,
    label: r.labelLow === r.labelHigh ? r.labelLow : `${r.labelLow}–${r.labelHigh}`,
    surcharge: r.surcharge,
    total: r.total,
    minimumApplied: r.minimumApplied,
  }));
}

export { RATES };

// Read-only views of the rate card for the public pricing summary and quote API
// (hull-cleaning-public.js). Exported so those surfaces derive every number from
// this module instead of copying it.
export { SURCHARGES, RUNNING_GEAR_MULTIPLIER, SEVERITY, MATRIX, PAINT_COLS };
