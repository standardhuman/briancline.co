export type CheckoutQuote =
  | { mode: 'exact'; amountCents: number }
  | { mode: 'range'; minCents: number; maxCents: number }

export type PricingConfig = Record<string, number>

const DEFAULTS: PricingConfig = {
  minimum_service_charge: 150,
  recurring_cleaning_rate: 4.5,
  onetime_cleaning_rate: 6,
  underwater_inspection_rate: 3.99,
  item_recovery_rate: 149,
  propeller_service_rate: 349,
  anodes_only_rate: 149,
  anode_installation_rate: 15,
}

// These three standalone-service prices are the customer-facing contract
// shipped by diving-calculator.js (RATES). Production's legacy
// business_pricing_config table currently contains rounded $200/$350/$4 values;
// using those here would make strict validation reject the shipped
// $149/$349/$3.99 checkout flows. Keep the shipped values pinned until both
// surfaces move to one provider price book. tests/checkout-quote-server.test.ts
// asserts these stay equal to the browser calculator's RATES.
export const SHIPPED_STANDALONE_RATES = {
  underwaterInspection: 3.99,
  itemRecovery: 149,
  propellerService: 349,
}

const CLEANING_SERVICE = 'Cleaning & Anodes'
const RUNNING_GEAR_SERVICE = 'Running Gear & Anodes'

// Running gear skips the broad hull, so it bills 70% of the comparable
// full-clean charge. The reduction applies to the hull rate, its boat-type /
// hull-type / propeller surcharges, and the growth surcharge. Anode
// installation fees are pass-through labor and are NEVER discounted — they are
// added after the multiplier, and they sit INSIDE the minimum-charge floor
// exactly as they do for 'Cleaning & Anodes' and 'Anodes Only'.
const RUNNING_GEAR_MULTIPLIER = 0.7

const PAINT_AGES = ['<6mo', '6-12mo', '1-1.5yr', '1.5-2yr', '2+yr'] as const
const LAST_CLEANED = ['<2', '2-4', '5-6', '7-8', '9-12', '13-24', '24+'] as const

const SEVERITY_SURCHARGE: Record<string, number> = {
  MIN: 0,
  'M-MOD': 0,
  MOD: 0,
  'M-H': 0.375,
  H: 0.5,
  'H-S': 0.75,
  S: 1,
  SEV: 2,
}

const MATRIX: Record<string, Array<string | null>> = {
  '<2': ['MIN', 'MIN', 'MIN', 'MOD', 'M-H'],
  '2-4': ['MIN', 'M-MOD', 'M-MOD', 'MOD', 'M-H'],
  '5-6': ['MOD', 'MOD', 'MOD', 'M-H', 'H'],
  '7-8': [null, 'M-H', 'M-H', 'H', 'H-S'],
  '9-12': [null, null, 'H', 'H-S', 'SEV'],
  '13-24': [null, null, 'H-S', 'S', 'SEV'],
  '24+': [null, null, null, 'S', 'SEV'],
}

const FREQUENCIES = new Set([
  'monthly', 'bimonthly', 'quarterly', 'one_time', 'one-time', 'onetime',
  '1', '2', '3', '6',
])

function configured(config: PricingConfig, key: string): number {
  const value = config[key]
  return Number.isFinite(value) && value > 0 ? value : DEFAULTS[key]
}

function dollarsToCents(amount: number): number | null {
  if (!Number.isFinite(amount) || amount <= 0) return null
  return Math.round(amount * 100)
}

// ── Pricing AS BILLED ──
// The same composition SailorSkills Pro bills (lib/hull-price.ts
// calculateHullTotal, lib/billing.ts calculateServiceBill; Pro W1-39, commit
// 409f86a97). MUST stay identical to src/services/lib/diving-calculator.js
// (priceAsBilled): tests/checkout-quote-server.test.ts pins the two together.
//   - ONE boat-type surcharge: powerboat wins, else a multihull hull type
//     (a sail multihull only from MULTIHULL_BY_HULL_TYPE_FROM).
//   - Boat-type and extra-propeller surcharges are percentages of the base.
//   - Growth is a percentage of base + those surcharges.
//   - The hull total rounds to the cent; the running-gear reduction is its own
//     cent-rounded amount; anode labor is added at full price; the minimum
//     floors that service fee.
export const MULTIHULL_BY_HULL_TYPE_FROM = '2027-01-01'

// The business calendar the bill uses (Pro lib/dates.ts OPERATOR_TIME_ZONE).
export function billingTodayYmd(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/Los_Angeles',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now)
}

function pricesByHullType(ymd: string): boolean {
  const d = typeof ymd === 'string' ? ymd.slice(0, 10) : ''
  return /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= MULTIHULL_BY_HULL_TYPE_FROM
}

function typeSurchargePct(boatType: string, hullType: string, ymd: string): number {
  if (boatType === 'powerboat') return 0.25
  if (boatType !== 'sailboat' || !pricesByHullType(ymd)) return 0
  if (hullType === 'catamaran') return 0.25
  if (hullType === 'trimaran') return 0.5
  return 0
}

const roundCents = (n: number): number => Math.round(n * 100) / 100

function positiveInteger(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) return null
  return value
}

export function parseSubmittedQuote(value: unknown): CheckoutQuote | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const quote = value as Record<string, unknown>

  if (quote.mode === 'exact') {
    if ('minCents' in quote || 'maxCents' in quote) return null
    const amountCents = positiveInteger(quote.amountCents)
    return amountCents == null ? null : { mode: 'exact', amountCents }
  }

  if (quote.mode === 'range') {
    if ('amountCents' in quote) return null
    const minCents = positiveInteger(quote.minCents)
    const maxCents = positiveInteger(quote.maxCents)
    if (minCents == null || maxCents == null || minCents >= maxCents) return null
    return { mode: 'range', minCents, maxCents }
  }

  return null
}

export function quotesEqual(left: CheckoutQuote | null, right: CheckoutQuote | null): boolean {
  if (!left || !right || left.mode !== right.mode) return false
  if (left.mode === 'exact' && right.mode === 'exact') {
    return left.amountCents === right.amountCents
  }
  if (left.mode === 'range' && right.mode === 'range') {
    return left.minCents === right.minCents && left.maxCents === right.maxCents
  }
  return false
}

function parseInteger(value: unknown, minimum: number, maximum: number): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const normalized = String(value).trim()
  if (!/^\d+$/.test(normalized)) return null
  const parsed = Number.parseInt(normalized, 10)
  return parsed >= minimum && parsed <= maximum ? parsed : null
}

function boatLengthFor(formData: any): number | null {
  const top = parseInteger(formData?.boatLength, 10, 300)
  const nestedRaw = formData?.serviceDetails?.boatLength
  if (nestedRaw == null || nestedRaw === '') return top
  const nested = parseInteger(nestedRaw, 10, 300)
  if (top == null || nested == null || top !== nested) return null
  return top
}

function foulingSurcharge(paintAge: string, lastCleaned: string): number | null {
  const column = PAINT_AGES.indexOf(paintAge as typeof PAINT_AGES[number])
  const row = MATRIX[lastCleaned]
  if (column < 0 || !row) return null

  let severity = row[column]
  if (severity == null) {
    severity = row.slice(column + 1).find((candidate) => candidate != null) ?? 'SEV'
  }
  return SEVERITY_SURCHARGE[severity] ?? null
}

function exact(amount: number): CheckoutQuote | null {
  const amountCents = dollarsToCents(amount)
  return amountCents == null ? null : { mode: 'exact', amountCents }
}

export function calculateCanonicalQuote(
  formData: any,
  config: PricingConfig = {},
  pricedForYmd: string = billingTodayYmd(),
): CheckoutQuote | null {
  const service = formData?.service
  const details = formData?.serviceDetails ?? {}
  const minimum = configured(config, 'minimum_service_charge')

  if (service === 'Item Recovery') {
    return exact(SHIPPED_STANDALONE_RATES.itemRecovery)
  }

  if (service === 'Propeller Service') {
    const propellers = parseInteger(formData?.propellerCount ?? details.propellerCount, 1, 8)
    if (propellers == null) return null
    return exact(SHIPPED_STANDALONE_RATES.propellerService * propellers)
  }

  if (service === 'Anodes Only') {
    const anodes = parseInteger(details.anodeCount ?? formData?.anodeCount ?? 0, 0, 100)
    if (anodes == null) return null
    return exact(Math.max(minimum, anodes * configured(config, 'anode_installation_rate')))
  }

  if (
    service !== CLEANING_SERVICE &&
    service !== RUNNING_GEAR_SERVICE &&
    service !== 'Underwater Inspection'
  ) return null

  const boatLength = boatLengthFor(formData)
  if (boatLength == null) return null
  if (!['sailboat', 'powerboat'].includes(details.boatType)) return null
  if (!['monohull', 'catamaran', 'trimaran'].includes(details.hullType)) return null

  // 'Running Gear & Anodes' prices off the same per-foot ladder, surcharges,
  // growth matrix, cadences and anode fees as 'Cleaning & Anodes'; the only
  // difference is the 0.70 reduction on the hull portion below.
  const isRunningGear = service === RUNNING_GEAR_SERVICE
  const isCleaning = service === CLEANING_SERVICE || isRunningGear
  const frequency = String(formData?.serviceInterval ?? '')
  if (isCleaning && !FREQUENCIES.has(frequency)) return null
  const isOneTime = !isCleaning || ['one_time', 'one-time', 'onetime'].includes(frequency)
  const rate = isCleaning
    ? configured(config, isOneTime ? 'onetime_cleaning_rate' : 'recurring_cleaning_rate')
    : SHIPPED_STANDALONE_RATES.underwaterInspection

  const base = boatLength * rate
  const typeAmount = base * typeSurchargePct(details.boatType, details.hullType, pricedForYmd)

  if (!isCleaning) return exact(Math.max(minimum, roundCents(base + typeAmount)))

  const propellers = parseInteger(details.propellerCount ?? 1, 1, 8)
  const anodes = parseInteger(details.anodeCount ?? 0, 0, 100)
  if (propellers == null || anodes == null) return null
  const extraProps = Math.max(0, propellers - 1)
  const propAmount = extraProps > 0 ? base * 0.1 * extraProps : 0
  const beforeGrowth = base + typeAmount + propAmount

  // Anode installation is billed at full price on top of the (possibly
  // discounted) hull portion, and counts toward the minimum charge: the bill's
  // order is hull, running-gear reduction, anode labor, then the floor.
  const anodeFees = anodes * configured(config, 'anode_installation_rate')
  const compose = (growth: number) => {
    const hullTotal = roundCents(beforeGrowth + beforeGrowth * growth)
    const reductionCents = isRunningGear
      ? Math.round(hullTotal * 100 * (1 - RUNNING_GEAR_MULTIPLIER))
      : 0
    const serviceFee = hullTotal - reductionCents / 100 + anodeFees
    return serviceFee < minimum ? minimum : roundCents(serviceFee)
  }

  const paintAge = typeof details.paintAge === 'string' ? details.paintAge : ''
  const lastCleaned = typeof details.lastCleaned === 'string' ? details.lastCleaned : ''
  const paintKnown = paintAge !== ''
  const cleanedKnown = lastCleaned !== ''

  if (paintKnown && !PAINT_AGES.includes(paintAge as typeof PAINT_AGES[number])) return null
  if (cleanedKnown && !LAST_CLEANED.includes(lastCleaned as typeof LAST_CLEANED[number])) return null

  if (!paintKnown || !cleanedKnown) {
    const minCents = dollarsToCents(compose(0))
    const maxCents = dollarsToCents(compose(2))
    if (minCents == null || maxCents == null) return null
    if (minCents === maxCents) return { mode: 'exact', amountCents: minCents }
    return { mode: 'range', minCents, maxCents }
  }

  const growth = foulingSurcharge(paintAge, lastCleaned)
  return growth == null ? null : exact(compose(growth))
}
