import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'
import Stripe from 'https://esm.sh/stripe@12.18.0?target=deno'
import {
  validateLead,
  verifyTurnstile,
  DEFAULT_ALLOWED_MARINAS,
  type LeadFormData,
} from '../_shared/lead-validation.ts'
import {
  BOAT_MATCH_SELECT,
  boatLookupPlan,
  chooseExistingBoat,
  customerBoatsInProvider,
  decideIntake,
  customerGate,
  emailsMatch,
  escapeIlikeLiteral,
  fillBlanks,
  hasEstablishedBoat,
  markCommittedBoats,
  ORDER_CHECK_SELECT,
  type CheckedOrder,
  type IntakeHold,
  normalizeLeadBoatId,
  planBoatWrite,
  proposedCustomer,
  withIntakeHoldMetadata,
  type MatchableBoat,
  withProposedCustomer,
} from '../_shared/boat-match.ts'
import { normalizeSchedulingRequest } from '../_shared/order-scheduling.ts'
import {
  resolveProviderOwnerUserId,
  type ProviderOwnerLookup,
} from '../_shared/provider-resolution.ts'
import {
  calculateCanonicalQuote,
  parseSubmittedQuote,
  quotesEqual,
  type CheckoutQuote,
} from '../_shared/checkout-quote.ts'
import {
  parsePromoClaimRow,
  promoErrorMessage,
  releaseReservedPromoClaim,
  type PromoApplied,
} from '../_shared/service-promo.ts'
import { resolveSecretKey } from '../_shared/supabase-keys.ts'
import { resolveMarina, type MarinaLookup } from '../_shared/marina-match.ts'
import {
  invoiceSnapshotFields,
  parsePaymentPreference,
  validateInvoiceAuthorization,
  withInvoiceMetadata,
} from '../_shared/invoice-terms.ts'
import {
  sendInvoiceOrderNotifications,
  type InvoiceNotificationDeps,
  type InvoiceOrderEmailRow,
} from '../_shared/invoice-order-notification.ts'
import {
  interpretSendSmsResponse,
  type OperatorOrderSmsInput,
  type SendSmsOutcome,
} from '../_shared/new-order-notification.ts'

const stripeMode = Deno.env.get('STRIPE_MODE') || 'test'
const stripeSecretKey = stripeMode === 'live'
  ? Deno.env.get('STRIPE_SECRET_KEY_LIVE')
  : Deno.env.get('STRIPE_SECRET_KEY_TEST')

console.log(`Stripe mode: ${stripeMode.toUpperCase()}`)

const stripe = new Stripe(stripeSecretKey ?? '', {
  apiVersion: '2023-10-16',
  httpClient: Stripe.createFetchHttpClient(),
})

const supabaseUrl = Deno.env.get('SUPABASE_URL') ?? ''
const supabaseServiceKey = resolveSecretKey()
// This function is deployed with verify_jwt = false (supabase/config.toml), so
// the platform gateway does not authenticate callers. Cloudflare Turnstile is
// the gate: it is mandatory and fails closed (secret unset, token missing,
// token invalid, or siteverify unreachable => reject) and runs before any DB
// read or Stripe call.
const turnstileSecret = (Deno.env.get('TURNSTILE_SECRET_KEY') ?? '').trim() || undefined

const allowedOrigins = [
  'https://briancline.co',
  'https://www.briancline.co',
  'https://sailorskills-estimator.vercel.app',
  'https://sailorskills-estimator-309d9lol8-brians-projects-bc2d3592.vercel.app',
  'https://diving.sailorskills.com',
  'https://sailorskills-site-redesign.sailorskills.com',
  'http://localhost:3000',
  'http://localhost:5173',
  'http://localhost:5175'
]

function getCorsHeaders(origin: string | null) {
  const isAllowed = origin && allowedOrigins.includes(origin)
  return {
    'Access-Control-Allow-Origin': isAllowed ? origin : allowedOrigins[0],
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  }
}

interface RateBucket { count: number; resetTime: number }
const rateLimitByIp = new Map<string, RateBucket>()
const rateLimitByEmail = new Map<string, RateBucket>()

function checkBucket(map: Map<string, RateBucket>, key: string, max: number, windowMs: number): boolean {
  const now = Date.now()
  const bucket = map.get(key)
  if (!bucket || now > bucket.resetTime) {
    map.set(key, { count: 1, resetTime: now + windowMs })
    return true
  }
  if (bucket.count >= max) return false
  bucket.count++
  return true
}

function checkRateLimits(ip: string | null, email: string | null): { ok: boolean; reason?: string } {
  if (ip) {
    if (!checkBucket(rateLimitByIp, ip, 2, 60 * 60 * 1000)) {
      return { ok: false, reason: `ip:${ip}` }
    }
  }
  if (email) {
    if (!checkBucket(rateLimitByEmail, email.toLowerCase(), 3, 24 * 60 * 60 * 1000)) {
      return { ok: false, reason: `email:${email}` }
    }
  }
  return { ok: true }
}

async function loadAllowedMarinas(supabase: any): Promise<string[]> {
  try {
    const { data, error } = await supabase
      .from('marinas').select('name').eq('is_allowed', true)
    if (error) {
      console.warn('marinas.is_allowed query failed; using fallback list:', error.message)
      return DEFAULT_ALLOWED_MARINAS
    }
    const names = (data || []).map((r: { name: string }) => r.name).filter(Boolean)
    return names.length > 0 ? names : DEFAULT_ALLOWED_MARINAS
  } catch {
    return DEFAULT_ALLOWED_MARINAS
  }
}

const INTERVAL_MONTHS: Record<string, number> = {
  '1': 1, monthly: 1, '2': 2, bimonthly: 2,
  '3': 3, quarterly: 3, '6': 6, biannual: 6,
}

/**
 * Record a non-fatal checkout bookkeeping write that failed.
 *
 * supabase-js RETURNS errors rather than throwing them, so an `await …insert()`
 * whose result is discarded swallows the failure completely: the request runs to
 * completion, the customer is charged, and the row simply never exists. That is
 * invisible until someone notices months later — a recurring boat that never
 * comes due, a billing address that was never saved.
 *
 * These writes deliberately do NOT fail the request. They are bookkeeping around
 * an order whose payment method is already being set up with Stripe; returning a
 * 400 here would tell the customer their order failed when it did not, which is
 * strictly worse than a missing row we can repair. So: log loudly, keep going.
 *
 * The log line is the ONLY signal today — this repo has no production error
 * monitoring (see `docs/2nd-tenant-GA-checklist.md` section 9, "Error
 * visibility"). Real alerting rides on that checklist item. The prefix is a
 * fixed, greppable token so a log search can find every instance, and `ref`
 * carries the order number (or the customer email for writes that happen before
 * the order number exists) so the affected row is identifiable.
 */
function logCheckoutWriteFailure(table: string, ref: string, error: unknown): void {
  console.error(
    `[checkout-write-failed] table=${table} ref=${ref} — request continued, row NOT written:`,
    error,
  )
}

const UUID_VALUE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
function isUuidValue(value: unknown): value is string {
  return typeof value === 'string' && UUID_VALUE_RE.test(value)
}

function providerOwnerLookup(supabase: any): ProviderOwnerLookup {
  const uniqueOwner = (rows: Array<{ owner_user_id: string }> | null): string | null =>
    rows?.length === 1 ? rows[0].owner_user_id : null

  return {
    async findEligibleOwnerById(id: string): Promise<string | null> {
      // Never put a non-uuid into the .or() filter string below (the caller
      // validates too; this keeps the lookup safe on its own).
      if (!isUuidValue(id)) return null
      const { data, error } = await supabase
        .from('service_providers').select('owner_user_id')
        .or(`owner_user_id.eq.${id},id.eq.${id}`)
        .eq('pro_enabled', true).eq('is_active', true)
        .not('owner_user_id', 'is', null).limit(2)
      if (error) throw error
      return uniqueOwner(data)
    },

    async findSoleEligibleOwner(): Promise<string | null> {
      const { data, error } = await supabase
        .from('service_providers').select('owner_user_id')
        .eq('pro_enabled', true).eq('is_active', true)
        .not('owner_user_id', 'is', null).limit(2)
      if (error) throw error
      return uniqueOwner(data)
    },
  }
}

// Read-only lookups for marina resolution (see _shared/marina-match.ts). Checkout
// never writes the marinas table: a customer's free text must not mint rows.
function marinaLookup(supabase: any): MarinaLookup {
  return {
    async findProviderId(ownerUserId: string): Promise<string | null> {
      const { data, error } = await supabase
        .from('service_providers').select('id').eq('owner_user_id', ownerUserId).limit(2)
      if (error) throw error
      return data?.length === 1 ? data[0].id : null
    },
    async findCandidates(providerId: string, pattern: string) {
      const { data, error } = await supabase
        .from('marinas').select('id, name, is_allowed, created_at')
        .eq('provider_id', providerId).ilike('name', pattern).limit(50)
      if (error) throw error
      return data || []
    },
    async countBoats(marinaId: string): Promise<number> {
      const { count, error } = await supabase
        .from('boats').select('id', { count: 'exact', head: true }).eq('marina_id', marinaId)
      if (error) throw error
      return count ?? 0
    },
  }
}

// ── Pay-by-invoice notifications ──
// Card orders are announced by diving-stripe-webhook (setup_intent.succeeded).
// Invoice orders have no SetupIntent, so this function announces them itself,
// using the same sender, keys, recipients and idempotency stamps as the webhook.
const resendApiKey = Deno.env.get('RESEND_API_KEY_DIVING') ?? Deno.env.get('RESEND_API_KEY') ?? ''
const orderNotifyPhoneE164 = (Deno.env.get('ORDER_NOTIFY_PHONE_E164') ?? '').trim()
const defaultProviderOwnerUserId = (Deno.env.get('DEFAULT_PROVIDER_OWNER_USER_ID') ?? '').trim()
const operatorSmsConfigValid = Boolean(
  supabaseUrl &&
  supabaseServiceKey &&
  defaultProviderOwnerUserId &&
  /^\+[1-9]\d{7,14}$/.test(orderNotifyPhoneE164)
)

const INVOICE_ORDER_EMAIL_SELECT = `order_number, service_type, service_interval, estimate_mode, estimated_amount, estimated_min_amount, estimated_max_amount, notes, service_details, dock, slip_number, requires_review, metadata,
  boat:boat_id ( name, length, make, model ), marina:marina_id ( name ), customer:customer_id ( name, email, phone )`

async function sendResendEmail(message: { to: string; subject: string; html: string }): Promise<void> {
  if (!resendApiKey) throw new Error('Resend API key is not configured')
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    signal: AbortSignal.timeout(10_000),
    headers: { Authorization: `Bearer ${resendApiKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: Deno.env.get('EMAIL_FROM_ADDRESS') || 'Brian Cline <diving@briancline.co>',
      to: [message.to], subject: message.subject, html: message.html,
    }),
  })
  if (!response.ok) throw new Error(`Resend rejected the email (HTTP ${response.status})`)
}

async function sendOperatorSms(to: string, body: string): Promise<SendSmsOutcome> {
  try {
    const response = await fetch(`${supabaseUrl}/functions/v1/send-sms`, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
      headers: {
        apikey: supabaseServiceKey,
        Authorization: `Bearer ${supabaseServiceKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ to, body }),
    })
    const raw = await response.text()
    let json: unknown = null
    try {
      json = JSON.parse(raw)
    } catch {
      return 'ambiguous'
    }
    return interpretSendSmsResponse(response.status, json)
  } catch {
    return 'ambiguous'
  }
}

function invoiceNotificationDeps(args: {
  supabase: any
  marinaNeedsReview: boolean
  smsInput: OperatorOrderSmsInput
}): InvoiceNotificationDeps {
  const { supabase } = args
  return {
    adminEmail: Deno.env.get('ADMIN_EMAILS') || 'standardhuman@gmail.com',
    marinaNeedsReview: args.marinaNeedsReview,
    async claimEmail(orderId: string): Promise<InvoiceOrderEmailRow | null> {
      const { data, error } = await supabase.from('service_orders')
        .update({ confirmation_email_sent_at: new Date().toISOString() })
        .eq('id', orderId).is('confirmation_email_sent_at', null)
        .select(INVOICE_ORDER_EMAIL_SELECT)
        .maybeSingle()
      if (error) throw new Error(`service_orders email-claim update failed: ${error.message}`)
      return data ?? null
    },
    async releaseEmail(orderId: string): Promise<void> {
      const { error } = await supabase.from('service_orders')
        .update({ confirmation_email_sent_at: null }).eq('id', orderId)
      if (error) throw new Error(`service_orders email-claim release failed: ${error.message}`)
    },
    sendEmail: sendResendEmail,
    sms: operatorSmsConfigValid
      ? {
          input: args.smsInput,
          deps: {
            recipient: orderNotifyPhoneE164,
            providerOwnerUserId: defaultProviderOwnerUserId,
            senderConfigured: true,
            async claim(orderId: string, providerOwnerUserId: string): Promise<string | null> {
              const claimToken = new Date().toISOString()
              const { data, error } = await supabase.from('service_orders')
                .update({ operator_sms_sent_at: claimToken })
                .eq('id', orderId).eq('provider_id', providerOwnerUserId)
                .is('operator_sms_sent_at', null)
                .select('id').maybeSingle()
              if (error) throw new Error(`operator SMS claim failed: ${error.message}`)
              return data ? claimToken : null
            },
            async release(orderId: string, providerOwnerUserId: string, claimToken: string): Promise<void> {
              const { data, error } = await supabase.from('service_orders')
                .update({ operator_sms_sent_at: null })
                .eq('id', orderId).eq('provider_id', providerOwnerUserId)
                .eq('operator_sms_sent_at', claimToken)
                .select('id').maybeSingle()
              if (error) throw new Error(`operator SMS release failed: ${error.message}`)
              if (!data) throw new Error('operator SMS release matched no retained claim')
            },
            send: sendOperatorSms,
            warn(message: string, context: Record<string, unknown>) {
              console.warn(message, context)
            },
          },
        }
      : null,
    warn(message: string, context: Record<string, unknown>) {
      console.warn(message, context)
    },
  }
}

serve(async (req) => {
  const origin = req.headers.get('origin')
  const corsHeaders = getCorsHeaders(origin)
  const remoteIp = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || null

  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey)
  let promoRedemptionId: string | null = null
  try {
    const payload = await req.json()
    const formData = payload.formData as LeadFormData & Record<string, any>

    if (!formData) {
      return new Response(JSON.stringify({ error: 'Missing formData' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 })
    }

    // Canonicalize the one-time marker. The order form sends "one_time" (underscore)
    // for one-time *cleaning* orders but the literal "one-time" (hyphen) for other
    // one-time services. Every downstream recurring check below compares against
    // "one-time", so without this an underscore one-time order is misread as
    // recurring — creating a service_schedule, flipping auto_charge_enabled, and
    // tagging it recurring_cleaning. Normalize once, here.
    if (formData.serviceInterval === 'one_time') formData.serviceInterval = 'one-time'
    if (formData.serviceDetails?.frequency === 'one_time') formData.serviceDetails.frequency = 'one-time'

    const rl = checkRateLimits(remoteIp, formData.customerEmail || null)
    if (!rl.ok) {
      return new Response(JSON.stringify({ error: 'Too many requests. Please try again later.' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 429 })
    }

    if (!turnstileSecret) {
      console.error('TURNSTILE_SECRET_KEY is not configured; rejecting checkout (fail closed)')
      return new Response(JSON.stringify({ error: 'Checkout is temporarily unavailable. Please try again later.' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 503 })
    }
    const turnstile = await verifyTurnstile(formData.turnstileToken, turnstileSecret, remoteIp)
    if (!turnstile.ok) {
      return new Response(JSON.stringify({ error: 'Verification failed. Please refresh and try again.' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 })
    }

    const sanitize = (text: string): string => {
      if (!text) return text
      return text.replace(/[<>]/g, '').trim().slice(0, 1000)
    }
    formData.customerName = sanitize(formData.customerName as string)
    formData.customerNotes = sanitize((formData.customerNotes as string) || '')
    formData.boatName = sanitize((formData.boatName as string) || '')
    formData.boatMake = sanitize((formData.boatMake as string) || '')
    formData.boatModel = sanitize((formData.boatModel as string) || '')
    if (formData.recoveryLocation) formData.recoveryLocation = sanitize(formData.recoveryLocation)
    if (formData.itemDescription) formData.itemDescription = sanitize(formData.itemDescription)
    // Optional "Any scheduling needs?" answer rides in service_details (kept apart
    // from customerNotes). Normalize it in place; drop the key when blank.
    if (formData.serviceDetails && typeof formData.serviceDetails === 'object') {
      const schedulingRequest = normalizeSchedulingRequest(formData.serviceDetails.schedulingRequest)
      if (schedulingRequest) formData.serviceDetails.schedulingRequest = schedulingRequest
      else delete formData.serviceDetails.schedulingRequest
    }

    const allowedMarinas = await loadAllowedMarinas(supabase)
    const isItemRecovery = formData.service === 'Item Recovery'
    const lead = validateLead(formData as LeadFormData, {
      allowedMarinas, turnstileSecret, remoteIp, skipBoatAndMarina: isItemRecovery,
    })
    if (!lead.ok) {
      return new Response(JSON.stringify({ error: lead.error || 'Submission rejected' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: lead.status || 400 })
    }
    // Pay-by-invoice (requires approval). Absent = 'card', so older clients keep
    // today's flow; any other value is rejected before a single write. An invoice
    // order always goes to review: it is held exactly like a marina-review order
    // (status pending_review, no recurring schedule) until approved in Pro.
    const paymentPreferenceResult = parsePaymentPreference((formData as any).paymentPreference)
    if (!paymentPreferenceResult.ok) {
      return new Response(JSON.stringify({ error: paymentPreferenceResult.error }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 })
    }
    const isInvoice = paymentPreferenceResult.preference === 'invoice'
    const leadRequiresReview = !!lead.requiresReview
    const baseRequiresReview = leadRequiresReview || isInvoice

    const auth = (formData as any).authorization
    if (!auth || typeof auth !== 'object') {
      return new Response(JSON.stringify({ error: 'Missing authorization payload' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 })
    }
    if (isInvoice) {
      // Invoice orders save no card, so there is no charge authorization to
      // accept; the pay-by-invoice terms (exact server version) replace it.
      const invoiceAuth = validateInvoiceAuthorization(auth)
      if (!invoiceAuth.ok) {
        return new Response(JSON.stringify({ error: invoiceAuth.error }),
          { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 })
      }
    } else if (auth.agreedToTerms !== true || auth.agreedToCharge !== true) {
      return new Response(JSON.stringify({ error: 'You must accept the Terms of Service and the charge authorization to continue.' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 })
    }
    const typedName = sanitize(String(auth.typedName || ''))
    if (!typedName || typedName.length < 2) {
      return new Response(JSON.stringify({ error: 'Typed name is required to authorize.' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 })
    }
    const normalize = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ')
    if (normalize(typedName) !== normalize(formData.customerName as string)) {
      return new Response(JSON.stringify({ error: 'Typed name must match the customer name on the order.' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 })
    }
    if (!auth.termsVersion || typeof auth.termsVersion !== 'string') {
      return new Response(JSON.stringify({ error: 'Missing terms version' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 })
    }
    const { data: tosRow } = await supabase
      .from('terms_documents').select('version')
      .eq('version', auth.termsVersion).eq('document_type', 'tos').maybeSingle()
    if (!tosRow) {
      return new Response(JSON.stringify({ error: 'Terms version not recognized. Please refresh and try again.' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 })
    }

    // Resolve the servicing provider BEFORE any DB write and fail closed if we can't.
    // When DEFAULT_PROVIDER_OWNER_USER_ID is set (it is in production) the
    // request's providerId hint is never read (_shared/provider-resolution.ts).
    // A provider-less order (provider_id = NULL) is invisible to every provider in the
    // Pro Orders queue, so it must never be created. This guard is the fix for the
    // regression where card-on-file orders were stamped with provider_id = NULL.
    const providerResolution = await resolveProviderOwnerUserId(providerOwnerLookup(supabase), {
      configuredOwnerUserId: Deno.env.get('DEFAULT_PROVIDER_OWNER_USER_ID'),
      payload,
      formData,
    })
    const providerOwnerUserId = providerResolution.ownerUserId
    if (!providerOwnerUserId) {
      console.error(`[create-payment-intent] Provider resolution failed: ${providerResolution.source}; refusing provider-unstamped order`)
      return new Response(JSON.stringify({ error: 'Could not determine the servicing provider for this order. Please try again or contact support.' }),
        { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 })
    }

    const { data: pricingData } = await supabase.from('business_pricing_config').select('config_key, config_value')
    let pricingConfig: Record<string, number> = {}
    if (pricingData) {
      pricingConfig = pricingData.reduce((acc, row) => {
        acc[row.config_key] = parseFloat(row.config_value); return acc
      }, {} as Record<string, number>)
    }

    // Accept the old exact-only payload during the site/function rollout, but
    // subject it to the same canonical calculation. New clients always send the
    // discriminated quote. This check remains before every customer/Stripe write.
    const legacyEstimateCents = Number.isFinite(Number(formData.estimate)) && Number(formData.estimate) > 0
      ? Math.round(Number(formData.estimate)) * 100
      : null
    const submittedQuote = parseSubmittedQuote(formData.quote)
      ?? (formData.quote == null && legacyEstimateCents != null
        ? { mode: 'exact', amountCents: legacyEstimateCents } as CheckoutQuote
        : null)
    const canonicalQuote = calculateCanonicalQuote(formData, pricingConfig)
    if (!submittedQuote || !canonicalQuote || !quotesEqual(submittedQuote, canonicalQuote)) {
      return new Response(JSON.stringify({
        error: 'Pricing changed while this page was open. Please refresh and review the updated estimate.',
        code: 'pricing_changed',
      }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 409 })
    }
    const checkoutQuote = canonicalQuote
    const exactAmount = checkoutQuote.mode === 'exact' ? checkoutQuote.amountCents / 100 : null
    const orderQuoteColumns = checkoutQuote.mode === 'exact'
      ? {
          estimate_mode: 'exact', estimated_amount: exactAmount,
          estimated_min_amount: null, estimated_max_amount: null,
        }
      : {
          estimate_mode: 'range', estimated_amount: null,
          estimated_min_amount: checkoutQuote.minCents / 100,
          estimated_max_amount: checkoutQuote.maxCents / 100,
        }

    // ── Who is this, and what may this anonymous request write? ──
    // This endpoint has no session, so it may only create new records or update
    // a boat that is still a LEAD. A boat that is already a customer's (and the
    // customer's own profile, billing address and Stripe record) is never
    // written from here: the order is attached and held for review instead, with
    // the submitted values on the order (see _shared/boat-match.ts). All lookups
    // are scoped to this provider and parameterized; a lookup error fails closed.
    const { data: existingCustomer, error: existingCustomerError } = await supabase
      .from('customers').select('*').eq('email', formData.customerEmail).maybeSingle()
    if (existingCustomerError) throw existingCustomerError

    const isBoatOrder = formData.service !== 'Item Recovery'
    const leadBoatId = isBoatOrder ? normalizeLeadBoatId((formData as any).leadBoatId) : null
    let idBoat: MatchableBoat | null = null
    const byCustomerId: MatchableBoat[] = []
    const byCustomerEmail: MatchableBoat[] = []
    for (const lookup of boatLookupPlan(leadBoatId, providerOwnerUserId, {
      customerId: existingCustomer?.id ?? null, customerEmail: formData.customerEmail,
    })) {
      if (lookup.kind === 'id') {
        const { data, error } = await supabase.from('boats').select(BOAT_MATCH_SELECT)
          .eq('id', lookup.id).eq('provider_id', lookup.providerOwnerUserId)
          .limit(1).maybeSingle()
        if (error) throw error
        idBoat = data ?? null
      } else if (lookup.kind === 'by-customer-id') {
        const { data, error } = await supabase.from('boats').select(BOAT_MATCH_SELECT)
          .eq('provider_id', lookup.providerOwnerUserId).eq('customer_id', lookup.customerId)
          .limit(500)
        if (error) throw error
        byCustomerId.push(...(data || []))
      } else {
        const { data, error } = await supabase.from('boats').select(BOAT_MATCH_SELECT)
          .eq('provider_id', lookup.providerOwnerUserId).ilike('customer_email', lookup.emailPattern)
          .limit(500)
        if (error) throw error
        byCustomerEmail.push(...(data || []))
      }
    }
    // A boat with a committed order (confirmed / in progress / completed in Pro,
    // or a card saved by the webhook) is a paying customer's boat even while its
    // client_status still says 'pending': never a writable lead.
    const candidateIds = [...new Set([idBoat?.id, ...byCustomerId.map((b) => b.id), ...byCustomerEmail.map((b) => b.id)]
      .filter((id): id is string => !!id))]
    let candidateOrders: CheckedOrder[] = []
    if (candidateIds.length > 0) {
      const { data, error } = await supabase.from('service_orders').select(ORDER_CHECK_SELECT)
        .eq('provider_id', providerOwnerUserId).in('boat_id', candidateIds).limit(1000)
      if (error) throw error
      candidateOrders = data || []
    }
    if (idBoat) idBoat = markCommittedBoats([idBoat], candidateOrders)[0]
    const customerBoats = markCommittedBoats(customerBoatsInProvider(
      { byCustomerId, byCustomerEmail }, providerOwnerUserId, formData.customerEmail,
    ), candidateOrders)

    // The customers row is keyed by email and has no tenant column: every
    // provider shares it. If it already belongs to an established customer
    // ANYWHERE (an established boat with any provider, a committed order, or a
    // Stripe customer this lead flow did not create), hold (_shared/boat-match.ts
    // customerGate). These reads are cross-provider on purpose and only decide
    // the hold; nothing from another provider is returned or written.
    let customerHoldReason: IntakeHold | null = hasEstablishedBoat(customerBoats) ? 'established_customer' : null
    if (!customerHoldReason && existingCustomer) {
      const { data: anyById, error: anyByIdError } = await supabase.from('boats').select(BOAT_MATCH_SELECT)
        .eq('customer_id', existingCustomer.id).limit(500)
      if (anyByIdError) throw anyByIdError
      const { data: anyByEmail, error: anyByEmailError } = await supabase.from('boats').select(BOAT_MATCH_SELECT)
        .ilike('customer_email', escapeIlikeLiteral(String(formData.customerEmail ?? '').trim())).limit(500)
      if (anyByEmailError) throw anyByEmailError
      const { data: customerOrders, error: customerOrdersError } = await supabase.from('service_orders')
        .select(ORDER_CHECK_SELECT).eq('customer_id', existingCustomer.id).limit(1000)
      if (customerOrdersError) throw customerOrdersError
      customerHoldReason = customerGate({
        customer: existingCustomer,
        boatsAnyProvider: [
          ...(anyById || []),
          ...(anyByEmail || []).filter((b: MatchableBoat) => emailsMatch(b.customer_email, formData.customerEmail)),
        ],
        orders: customerOrders || [],
      })
    }

    const existingBoat = isBoatOrder
      ? chooseExistingBoat({
          idRow: idBoat, customerBoats, boatName: formData.boatName,
          customerEmail: formData.customerEmail, providerOwnerUserId,
        })
      : null
    const intake = decideIntake({
      matchedBoat: existingBoat,
      customerHold: customerHoldReason,
      baseRequiresReview,
    })
    const requiresReview = intake.requiresReview
    if (intake.hold) {
      console.log(`[create-payment-intent] intake held for review: ${intake.hold}${existingBoat ? ` boat=${existingBoat.id}` : ''}`)
    }

    // The customers row. A new email gets a new row (upsert, as before). An
    // existing row is never overwritten from this anonymous request: on the
    // lead path only its BLANK fields are filled; differing values are kept and
    // recorded on the order as metadata.proposed_customer. A held order does not
    // touch it at all.
    let customer: any = existingCustomer
    let customerConflict = false
    if (!existingCustomer) {
      const { data: upserted, error: customerError } = await supabase
        .from('customers').upsert({
          email: formData.customerEmail, name: formData.customerName,
          phone: formData.customerPhone, birthday: formData.customerBirthday || null,
        }, { onConflict: 'email' }).select().single()
      if (customerError) throw customerError
      customer = upserted
    } else if (intake.writeCustomerProfile) {
      const { patch, conflicts } = fillBlanks(existingCustomer, {
        name: formData.customerName, phone: formData.customerPhone, birthday: formData.customerBirthday || null,
      })
      customerConflict = conflicts.length > 0
      if (Object.keys(patch).length > 0) {
        const { data: filled, error: fillError } = await supabase.from('customers')
          .update(patch).eq('id', existingCustomer.id).select().single()
        if (fillError) logCheckoutWriteFailure('customers', `email:${formData.customerEmail}`, fillError)
        else if (filled) customer = filled
      }
    }
    if (!customer) throw new Error('Failed to create or retrieve customer')

    // Stripe: normal path only. A held order makes no Stripe call at all: no
    // SetupIntent on an existing customer's Stripe record (which would attach a
    // card to it and, for a recurring order, switch on auto-charge in the
    // webhook), and no new Stripe customer linked to an existing customers row.
    let stripeCustomer: any = null
    if (intake.useStripe) {
      let needsNewCustomer = false
      if (customer.stripe_customer_id) {
        try {
          stripeCustomer = await stripe.customers.retrieve(customer.stripe_customer_id)
          if ((stripeCustomer as any).deleted) needsNewCustomer = true
        } catch { needsNewCustomer = true }
      } else {
        needsNewCustomer = true
      }
      if (needsNewCustomer) {
        stripeCustomer = await stripe.customers.create({
          email: formData.customerEmail, name: formData.customerName, phone: formData.customerPhone,
          address: {
            line1: formData.billingAddress, city: formData.billingCity, state: formData.billingState, country: 'US',
          },
        })
        // Pre-order writes reference the customer email: `orderNumber` is not
        // generated until the order row is created, further down.
        const { error: linkError } = await supabase.from('customers')
          .update({ stripe_customer_id: stripeCustomer.id }).eq('id', customer.id)
        if (linkError) logCheckoutWriteFailure('customers', `email:${formData.customerEmail}`, linkError)
      }
    }
    const orderStripeCustomerId: string | null = stripeCustomer?.id ?? null

    if (intake.writeBillingAddress) {
      const { data: existingAddress } = await supabase.from('addresses')
        .select('*').eq('customer_id', customer.id).eq('type', 'billing').single()
      const addressData = {
        customer_id: customer.id, type: 'billing', street: formData.billingAddress,
        city: formData.billingCity, state: formData.billingState, zip: formData.billingZip || null,
      }
      if (existingAddress) {
        // Fill blanks only; a different stored address is kept (proposed_customer).
        const { patch, conflicts } = fillBlanks(existingAddress, {
          street: addressData.street, city: addressData.city, state: addressData.state, zip: addressData.zip,
        })
        if (conflicts.length > 0) customerConflict = true
        if (Object.keys(patch).length > 0) {
          const { error: addressError } = await supabase.from('addresses')
            .update(patch).eq('id', existingAddress.id)
          if (addressError) logCheckoutWriteFailure('addresses', `email:${formData.customerEmail}`, addressError)
        }
      } else {
        const { error: addressError } = await supabase.from('addresses').insert(addressData)
        if (addressError) logCheckoutWriteFailure('addresses', `email:${formData.customerEmail}`, addressError)
      }
    }

    // Link the order to an EXISTING marinas row (provider-scoped, case/space-
    // insensitive). Never create one from customer text: on no match marina_id
    // stays NULL, the free-text boats.marina is kept, and we warn so the marina
    // can be added in Pro and the boat linked. A lookup error is non-fatal.
    let marinaId: string | null = null
    if (formData.service !== 'Item Recovery' && formData.marinaName && formData.marinaName !== 'See recovery location') {
      try {
        const marinaMatch = await resolveMarina(marinaLookup(supabase), {
          marinaName: formData.marinaName, providerOwnerUserId,
        })
        if (marinaMatch.source === 'match') {
          marinaId = marinaMatch.marinaId
        } else {
          console.warn(`[checkout-marina-unlinked] reason=${marinaMatch.source} marina=${JSON.stringify(formData.marinaName)} ref=email:${formData.customerEmail} — marina_id left NULL, free text kept`)
        }
      } catch (e) {
        console.warn(`[checkout-marina-unlinked] reason=lookup_error marina=${JSON.stringify(formData.marinaName)} ref=email:${formData.customerEmail}:`, e)
      }
    }

    let boat: any = null
    let proposedBoat: Record<string, unknown> | null = null
    if (isBoatOrder) {
      const boatData: any = {
        customer_id: customer.id, provider_id: providerOwnerUserId,
        customer_name: formData.customerName,
        customer_email: formData.customerEmail, customer_phone: formData.customerPhone,
        // Populate owner_* / billing_email so the boat isn't orphaned (invisible in
        // Pro's boat search, which requires provider_id + is_active + owner context).
        owner_name: formData.customerName, owner_email: formData.customerEmail,
        billing_email: formData.customerEmail,
        name: formData.boatName, make: formData.boatMake, model: formData.boatModel,
        length: parseInt(String(formData.boatLength || '0'), 10) || 0, marina: formData.marinaName || null,
        dock: formData.dock || null, slip: formData.slipNumber || null, is_active: true,
      }
      // Only set marina_id when resolved, so an unmatched name never clears a
      // link Pro already made on an existing boat.
      if (marinaId) boatData.marina_id = marinaId
      if (formData.serviceDetails) {
        if (formData.serviceDetails.boatType) boatData.type = formData.serviceDetails.boatType
        if (formData.serviceDetails.hullType) boatData.hull_type = formData.serviceDetails.hullType
        if (formData.serviceDetails.twinEngines !== undefined) boatData.twin_engines = formData.serviceDetails.twinEngines
      }
      // The match was made above (existingBoat). planBoatWrite: no match ⇒ a new
      // lead boat; a lead ⇒ updated, never re-stamping a provider_id/customer_id
      // already set to something else; an established boat ⇒ NO write, the
      // order attaches to it and the submitted fields go on the order.
      const write = planBoatWrite(existingBoat, boatData)
      if (write.action === 'attach') {
        boat = existingBoat
        proposedBoat = write.proposedBoat
      } else if (write.action === 'update') {
        // Pro charges resolve the Stripe customer from boats.stripe_customer_id;
        // a boat without it gets a twin Stripe customer at first charge. Stamp it
        // on a lead that has none. Never overwrite a different existing id.
        if (!existingBoat?.stripe_customer_id) {
          if (orderStripeCustomerId) write.patch.stripe_customer_id = orderStripeCustomerId
        } else if (orderStripeCustomerId && existingBoat.stripe_customer_id !== orderStripeCustomerId) {
          console.warn(`[checkout-boat-stripe-mismatch] boat=${existingBoat.id} boat_stripe=${existingBoat.stripe_customer_id} checkout_stripe=${orderStripeCustomerId} — boat id kept`)
        }
        const { data: updatedBoat, error: boatError } = await supabase.from('boats')
          .update(write.patch).eq('id', write.id).eq('provider_id', providerOwnerUserId).select().single()
        if (boatError) logCheckoutWriteFailure('boats', `email:${formData.customerEmail}`, boatError)
        boat = updatedBoat
      } else {
        if (orderStripeCustomerId) write.row.stripe_customer_id = orderStripeCustomerId
        const { data: newBoat, error: boatError } = await supabase.from('boats')
          .insert(write.row).select().single()
        if (boatError) logCheckoutWriteFailure('boats', `email:${formData.customerEmail}`, boatError)
        boat = newBoat
      }
    }

    // Idempotency / double-submit guard. A confirmed double-submit created two identical
    // orders ~20s apart (duplicate service_orders + order_authorizations + setup intents).
    // Before creating a new order, look for a very-recent identical still-open order for
    // this customer/boat/service/amount and, if found, return its existing setup intent
    // instead of duplicating everything below. Customer/boat/address above are all
    // upserts/updates (marina is a read-only lookup), so they don't duplicate; only
    // what follows this point does.
    {
      const DEDUPE_WINDOW_MS = 2 * 60 * 1000
      const since = new Date(Date.now() - DEDUPE_WINDOW_MS).toISOString()
      let dupQuery = supabase.from('service_orders')
        .select('id, order_number, stripe_setup_intent_id, requires_review')
        .eq('customer_id', customer.id)
        .eq('service_type', formData.service)
        .eq('estimate_mode', checkoutQuote.mode)
        .in('status', ['pending', 'pending_review'])
        .gte('created_at', since)
        .order('created_at', { ascending: false })
        .limit(1)
      dupQuery = checkoutQuote.mode === 'exact'
        ? dupQuery.eq('estimated_amount', checkoutQuote.amountCents / 100)
        : dupQuery
            .eq('estimated_min_amount', checkoutQuote.minCents / 100)
            .eq('estimated_max_amount', checkoutQuote.maxCents / 100)
      dupQuery = boat?.id ? dupQuery.eq('boat_id', boat.id) : dupQuery.is('boat_id', null)
      // An invoice order has no setup intent to reuse, so it dedupes on the same
      // keys minus the SI, restricted to earlier INVOICE orders: a card attempt
      // the customer abandoned before switching to invoice must not swallow the
      // invoice request.
      if (isInvoice) dupQuery = dupQuery.eq('metadata->>payment_preference', 'invoice')
      // A held order (no SetupIntent) dedupes only against earlier held orders,
      // and a normal order never against a held one.
      dupQuery = intake.hold
        ? dupQuery.not('metadata->>intake_hold', 'is', null)
        : dupQuery.is('metadata->>intake_hold', null)
      const { data: recentDup } = (await dupQuery.maybeSingle()) as { data: any }
      if ((isInvoice || intake.hold) && recentDup) {
        console.log(`[create-payment-intent] Idempotent reuse of recent ${isInvoice ? 'invoice' : 'held'} order ${recentDup.order_number} (${recentDup.id})`)
        return new Response(JSON.stringify({
          clientSecret: null, intentType: 'none',
          orderId: recentDup.id, orderNumber: recentDup.order_number,
          requiresReview: recentDup.requires_review, deduped: true,
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 })
      }
      if (recentDup?.stripe_setup_intent_id) {
        try {
          const existingIntent = await stripe.setupIntents.retrieve(recentDup.stripe_setup_intent_id)
          if (existingIntent?.client_secret && existingIntent.status !== 'canceled') {
            console.log(`[create-payment-intent] Idempotent reuse of recent order ${recentDup.order_number} (${recentDup.id})`)
            return new Response(JSON.stringify({
              clientSecret: existingIntent.client_secret, intentType: 'setup',
              orderId: recentDup.id, orderNumber: recentDup.order_number,
              requiresReview: recentDup.requires_review, deduped: true,
            }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 })
          }
        } catch (e) {
          console.warn('[create-payment-intent] Could not reuse recent setup intent; creating a new order:', (e as Error).message)
        }
      }
    }

    // Promo code claim. Placed after the dedupe block (so a deduped resubmit returns
    // early above and never re-burns the once-per-customer redemption) and before the
    // order is constructed, so a successful claim can be stamped onto orderData below.
    const promoCode = typeof formData.promoCode === 'string' ? formData.promoCode.trim().slice(0, 64) : ''
    let promoApplied: PromoApplied | null = null
    if (promoCode) {
      // No code is gated to a plan type here: WELCOME26 is a flat $75 off the
      // first cleaning on one-time and recurring orders alike, and serialized
      // marina vouchers always applied to both. p_is_recurring is still passed
      // so the DB-side config owns any plan restriction a future code needs.
      const isRecurringPromoOrder = formData.serviceInterval !== 'one-time'
      const { data: promoData, error: promoRpcError } = await supabase.rpc('claim_service_promo', {
        p_code: promoCode,
        p_email: formData.customerEmail,
        p_is_recurring: isRecurringPromoOrder,
      })
      if (promoRpcError) {
        return new Response(JSON.stringify({
          error: promoErrorMessage('rpc_failure'),
          promoError: 'rpc_failure',
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 500 })
      }
      const promoRow = Array.isArray(promoData) ? promoData[0] : promoData
      const parsedPromo = parsePromoClaimRow(promoRow, promoCode)
      if (!parsedPromo.ok) {
        const status = parsedPromo.errorCode === 'rpc_failure' ? 500 : 400
        return new Response(JSON.stringify({
          error: promoErrorMessage(parsedPromo.errorCode),
          promoError: parsedPromo.errorCode,
        }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status })
      }
      promoRedemptionId = parsedPromo.redemptionId
      promoApplied = parsedPromo.applied
    }

    const orderNumber = `ORD-${Date.now()}-${Math.random().toString(36).substr(2, 5).toUpperCase()}`
    const orderData: any = {
      order_number: orderNumber, provider_id: providerOwnerUserId,
      customer_id: customer.id, boat_id: boat?.id || null,
      marina_id: marinaId, dock: formData.dock || null, slip_number: formData.slipNumber || null,
      service_type: formData.service, service_interval: formData.serviceInterval || 'one-time',
      ...orderQuoteColumns, status: requiresReview ? 'pending_review' : 'pending',
      service_details: formData.serviceDetails || null, notes: formData.customerNotes || null,
      requires_review: requiresReview,
    }
    if (promoRedemptionId) {
      orderData.promo_redemption_id = promoRedemptionId
    }
    if (formData.service === 'Item Recovery') {
      orderData.metadata = {
        recoveryLocation: formData.recoveryLocation, itemDescription: formData.itemDescription, lostDate: formData.dropDate,
      }
    }
    if (isInvoice) {
      orderData.metadata = withInvoiceMetadata(orderData.metadata)
    }
    if (!intake.hold && customerConflict) {
      orderData.metadata = withProposedCustomer(orderData.metadata, proposedCustomer(formData))
    }
    if (intake.hold) {
      // Same key and shape as Pro's hosted intake (metadata.proposed_boat: the
      // boat columns that would have been written, minus customer_id /
      // provider_id / is_active / stripe_customer_id), so one Orders UI can show
      // both. proposed_customer carries the contact + billing values not written.
      orderData.metadata = withIntakeHoldMetadata(orderData.metadata, intake.hold, {
        proposedBoat, proposedCustomer: proposedCustomer(formData),
      })
    }
    const { data: order, error: orderError } = await supabase.from('service_orders').insert(orderData).select().single()
    if (orderError) throw orderError
    if (!order) throw new Error('Failed to create order')

    if (formData.serviceInterval !== 'one-time' && !requiresReview && intake.createServiceRows) {
      const intervalMonths = INTERVAL_MONTHS[String(formData.serviceInterval || '')] || 1
      // This is the row that makes a recurring order actually recur. If it is
      // lost the order still completes and the card is still saved, so the
      // failure is invisible until the boat never comes due — log it loudly.
      const { error: scheduleError } = await supabase.from('service_schedules').insert({
        customer_id: customer.id, boat_id: boat?.id,
        service_type: formData.service, interval_months: intervalMonths,
        next_service_date: new Date(Date.now() + (intervalMonths * 30 * 24 * 60 * 60 * 1000)),
      })
      if (scheduleError) logCheckoutWriteFailure('service_schedules', orderNumber, scheduleError)
    }

    const serviceTypeMap: Record<string, string> = {
      'Cleaning & Anodes': formData.serviceInterval === 'one-time' ? 'onetime_cleaning' : 'recurring_cleaning',
      // One-time and recurring both map to 'running_gear' — unlike cleaning this
      // service does not split into onetime_/recurring_ variants; the Pro side
      // owns the downstream scheduling semantics.
      'Running Gear & Anodes': 'running_gear',
      'Underwater Inspection': 'underwater_inspection', 'Item Recovery': 'item_recovery',
      'Propeller Service': 'propeller_service', 'Anodes Only': 'anodes_only',
    }
    const frequencyMap: Record<string, string> = {
      'one-time': 'one-time', '1': 'monthly', monthly: 'monthly',
      '2': 'two_months', bimonthly: 'two_months',
      '3': 'quarterly', quarterly: 'quarterly', '6': 'biannual', biannual: 'biannual',
    }
    const customerServiceData = {
      customer_id: orderStripeCustomerId, boat_id: boat?.id || null,
      service_type: serviceTypeMap[String(formData.service || '')] || 'onetime_cleaning',
      service_name: formData.service,
      frequency: frequencyMap[String(formData.serviceInterval || '')] || 'one-time',
      base_price: exactAmount, boat_length: parseInt(String(formData.boatLength || '0'), 10) || null,
      includes_anodes: formData.serviceDetails?.includesAnodes || false,
      twin_engines: formData.serviceDetails?.twinEngines || false,
      hull_type: formData.serviceDetails?.hullType || null,
      boat_type: formData.serviceDetails?.boatType || null,
      status: requiresReview ? 'pending_review' : 'active',
      notes: formData.customerNotes || null,
    }
    if (intake.createServiceRows) {
      const { error: customerServiceError } = await supabase
        .from('customer_services').insert(customerServiceData)
      if (customerServiceError) {
        logCheckoutWriteFailure('customer_services', orderNumber, customerServiceError)
      }
    }

    const quoteMetadata: Record<string, string> = checkoutQuote.mode === 'exact'
      ? {
          quote_mode: checkoutQuote.mode,
          estimated_amount: (checkoutQuote.amountCents / 100).toString(),
        }
      : {
          quote_mode: checkoutQuote.mode,
          estimated_min: (checkoutQuote.minCents / 100).toString(),
          estimated_max: (checkoutQuote.maxCents / 100).toString(),
        }

    const isRecurringOrder = formData.serviceInterval !== 'one-time'
    const annualizedCents = (() => {
      if (!isRecurringOrder || checkoutQuote.mode !== 'exact') return null
      const monthsBetween = INTERVAL_MONTHS[String(formData.serviceInterval || '')] || 1
      if (monthsBetween < 1) return null
      const perYear = Math.round(12 / monthsBetween)
      return checkoutQuote.amountCents * perYear
    })()

    // ── Pay-by-invoice order, or an order held for review: no SetupIntent, no card. ──
    // Same authorization evidence as a card order (typed name, ToS version, IP,
    // user agent, quote) plus, for invoice, the pay-by-invoice terms the customer
    // accepted. No setup_intent.succeeded webhook will ever fire for this order,
    // so the confirmation emails and operator SMS are sent from here (non-fatal).
    // A held card order saves no card: the operator confirms payment on review
    // (the customer's card on file, or a card link from Pro).
    if (isInvoice || intake.hold) {
      const { data: invoiceAuthRow, error: invoiceAuthError } = await supabase
        .from('order_authorizations').insert({
          customer_id: customer.id, service_order_id: order.id, authorization_ip: remoteIp,
          user_agent: typeof auth.userAgent === 'string' ? auth.userAgent.slice(0, 1000) : null,
          typed_name: typedName, terms_version: auth.termsVersion,
          // The Recurring Authorization Agreement covers charging a saved card;
          // an invoice customer saved none and was not shown it.
          recurring_terms_version: !isInvoice && isRecurringOrder
            ? (auth.recurringTermsVersion || auth.termsVersion) : null,
          quote_mode: checkoutQuote.mode,
          quoted_price_cents: checkoutQuote.mode === 'exact' ? checkoutQuote.amountCents : null,
          quoted_min_cents: checkoutQuote.mode === 'range' ? checkoutQuote.minCents : null,
          quoted_max_cents: checkoutQuote.mode === 'range' ? checkoutQuote.maxCents : null,
          quoted_frequency: formData.serviceInterval, quoted_service_type: formData.service,
          quoted_annualized_cents: annualizedCents,
          quote_snapshot: {
            service: formData.service, interval: formData.serviceInterval, quote: checkoutQuote,
            boatLength: formData.boatLength, boatType: formData.serviceDetails?.boatType,
            hullType: formData.serviceDetails?.hullType, serviceDetails: formData.serviceDetails || null,
            referer: auth.referer || null,
            authorizedAt: auth.authorizedAt || new Date().toISOString(),
            ...(isInvoice ? invoiceSnapshotFields() : {}),
            ...(intake.hold ? { intakeHold: intake.hold } : {}),
          },
          is_recurring: isRecurringOrder, stripe_customer_id: orderStripeCustomerId,
          stripe_setup_intent_id: null,
        }).select('id').single()
      if (invoiceAuthError) {
        console.error('Failed to write order_authorizations:', invoiceAuthError)
        throw new Error('Could not record authorization')
      }

      const { error: linkInvoiceOrderError } = await supabase.from('service_orders').update({
        stripe_customer_id: orderStripeCustomerId,
        order_authorization_id: invoiceAuthRow.id,
      }).eq('id', order.id)
      if (linkInvoiceOrderError) logCheckoutWriteFailure('service_orders', orderNumber, linkInvoiceOrderError)

      const notification = await sendInvoiceOrderNotifications(order.id, invoiceNotificationDeps({
        supabase,
        marinaNeedsReview: leadRequiresReview,
        smsInput: {
          orderId: order.id,
          providerId: order.provider_id ?? providerOwnerUserId,
          orderNumber,
          boatName: boat?.name ?? null,
          // Only a known service name reaches the SMS body; anything else reads "Service".
          serviceLabel: Object.prototype.hasOwnProperty.call(serviceTypeMap, String(formData.service || ''))
            ? String(formData.service) : null,
          isTest: order.is_test === true,
          stripeLivemode: stripeMode === 'live',
        },
      }))
      console.log(`[create-payment-intent] ${isInvoice ? 'invoice' : 'held'} order ${orderNumber} notifications: email=${notification.email} sms=${notification.sms.status}`)

      return new Response(JSON.stringify({
        clientSecret: null, intentType: 'none', orderId: order.id, orderNumber, requiresReview,
        ...(promoApplied ? { promoApplied } : {}),
      }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 })
    }

    const setupIntent = await stripe.setupIntents.create({
      customer: stripeCustomer.id, payment_method_types: ['card'], usage: 'off_session',
      metadata: {
        order_id: order.id, order_number: orderNumber, service_type: formData.service,
        service_interval: formData.serviceInterval, ...quoteMetadata,
        requires_review: String(requiresReview),
      },
    })
    const clientSecret = setupIntent.client_secret
    const intentType = 'setup'

    const { data: authRow, error: authError } = await supabase
      .from('order_authorizations').insert({
        customer_id: customer.id, service_order_id: order.id, authorization_ip: remoteIp,
        user_agent: typeof auth.userAgent === 'string' ? auth.userAgent.slice(0, 1000) : null,
        typed_name: typedName, terms_version: auth.termsVersion,
        recurring_terms_version: isRecurringOrder ? (auth.recurringTermsVersion || auth.termsVersion) : null,
        quote_mode: checkoutQuote.mode,
        quoted_price_cents: checkoutQuote.mode === 'exact' ? checkoutQuote.amountCents : null,
        quoted_min_cents: checkoutQuote.mode === 'range' ? checkoutQuote.minCents : null,
        quoted_max_cents: checkoutQuote.mode === 'range' ? checkoutQuote.maxCents : null,
        quoted_frequency: formData.serviceInterval, quoted_service_type: formData.service,
        quoted_annualized_cents: annualizedCents,
        quote_snapshot: {
          service: formData.service, interval: formData.serviceInterval, quote: checkoutQuote,
          boatLength: formData.boatLength, boatType: formData.serviceDetails?.boatType,
          hullType: formData.serviceDetails?.hullType, serviceDetails: formData.serviceDetails || null,
          referer: auth.referer || null,
          authorizedAt: auth.authorizedAt || new Date().toISOString(),
        },
        is_recurring: isRecurringOrder, stripe_customer_id: stripeCustomer.id,
        stripe_setup_intent_id: setupIntent.id,
      }).select('id').single()
    if (authError) {
      console.error('Failed to write order_authorizations:', authError)
      try { await stripe.setupIntents.cancel(setupIntent.id) } catch (e) { console.error('cancel failed:', e) }
      throw new Error('Could not record authorization')
    }

    // Links the order to its setup intent and authorization. The setup intent
    // already exists at this point, so failing the request would strand it;
    // the linkage can be repaired from the authorization row and Stripe metadata.
    const { error: linkOrderError } = await supabase.from('service_orders').update({
      stripe_customer_id: stripeCustomer.id,
      stripe_setup_intent_id: setupIntent.id,
      order_authorization_id: authRow.id,
    }).eq('id', order.id)
    if (linkOrderError) logCheckoutWriteFailure('service_orders', orderNumber, linkOrderError)

    return new Response(JSON.stringify({
      clientSecret, intentType, orderId: order.id, orderNumber, requiresReview,
      ...(promoApplied ? { promoApplied } : {}),
    }), { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 200 })
  } catch (error: any) {
    console.error('Error:', error)
    await releaseReservedPromoClaim(supabase, promoRedemptionId)
    return new Response(JSON.stringify({ error: error.message }),
      { headers: { ...corsHeaders, 'Content-Type': 'application/json' }, status: 400 })
  }
})
