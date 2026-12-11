// Boat-match decision for create-payment-intent: which existing boat (if any)
// an incoming order attaches to, and what the public request may write.
//
// Background: the field-capture flow (SailorSkills Pro) creates a `pending` lead
// boat, then hands the customer a checkout link. When the customer completes
// checkout the order must attach to THAT boat, not create a duplicate. Pro's link
// carries an explicit `leadBoatId` for that.
//
// Security rules (mirrors Pro's hosted order intake, lib/hosted-order.ts,
// isHostedReusableLead / hostedEmailMatches). create-payment-intent is a PUBLIC
// endpoint (no session, Turnstile only), so:
//   * Every lookup is scoped to the resolved provider (boats.provider_id = the
//     provider's owner_user_id). The database is shared by several tenants.
//   * No submitted text is ever interpolated into a PostgREST filter string.
//     Lookups are parameterized (`.eq`, `.ilike` with wildcards escaped); the boat
//     name is compared in code, never sent as a filter.
//   * A boat matched by `leadBoatId` must carry the submitted email (trimmed,
//     case-insensitive). A lead with no email on it does not match.
//   * Only a boat that is still a LEAD may be written: client_status 'pending',
//     or 'cancelled' with lead_lost_at set (a lead archived as lost). Every other
//     boat (active_sub, active_onetime, paused, a customer who cancelled their
//     plan, legacy NULL) is ESTABLISHED: the order is attached for review and the
//     submitted fields ride on the order as metadata.proposed_boat.
//
// This module is the PURE decision layer (no Deno / Stripe / supabase imports)
// so it is unit-testable from the site's vitest suite. The edge function runs
// the lookups the plan describes and feeds the rows back through the helpers.

/** Normalize a client-supplied leadBoatId. Empty / non-string / whitespace ⇒
 *  null, which the plan treats as "no id, use the customer's boats only". */
export function normalizeLeadBoatId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** The boat columns every lookup selects. */
export const BOAT_MATCH_SELECT =
  'id, name, provider_id, customer_id, customer_email, client_status, lead_lost_at, stripe_customer_id';

export interface MatchableBoat {
  id: string;
  name?: string | null;
  provider_id?: string | null;
  customer_id?: string | null;
  customer_email?: string | null;
  client_status: string | null;
  lead_lost_at?: string | null;
  stripe_customer_id?: string | null;
  /** Set by the caller when the boat has a committed order (isCommittedOrder):
   *  a paying customer's boat is never a writable lead, whatever its status. */
  has_committed_order?: boolean;
}

/** A boat a public submission may update: still a lead (same rule as Pro),
 *  and no order on it has been confirmed, completed or had a card saved. */
export function isWritableLead(
  boat: Pick<MatchableBoat, 'client_status' | 'lead_lost_at'> & { has_committed_order?: boolean },
): boolean {
  if (boat.has_committed_order) return false;
  if (boat.client_status === 'pending') return true;
  return boat.client_status === 'cancelled' && !!boat.lead_lost_at;
}

/** Case-insensitive, trimmed email equality; an empty side never matches. */
export function emailsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = (a ?? '').trim().toLowerCase();
  const y = (b ?? '').trim().toLowerCase();
  return x.length > 0 && x === y;
}

/** Escape LIKE/ILIKE wildcards so the value matches only itself (exact,
 *  case-insensitive). Backslash is PostgreSQL's default LIKE escape. */
export function escapeIlikeLiteral(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A single parameterized lookup the edge function runs. */
export type BoatLookup =
  | {
      /** Exact lead-boat id, scoped to the resolved provider. */
      kind: 'id';
      id: string;
      providerOwnerUserId: string;
    }
  | {
      /** This provider's boats linked to the customers row by id. */
      kind: 'by-customer-id';
      customerId: string;
      providerOwnerUserId: string;
    }
  | {
      /** This provider's boats whose customer_email equals the submitted one
       *  (case-insensitive, wildcards escaped). */
      kind: 'by-customer-email';
      emailPattern: string;
      providerOwnerUserId: string;
    };

/**
 * The lookups to run. Every one is scoped to the provider and parameterized; no
 * boat name or email is ever placed in an `.or()` string. The by-customer
 * lookups return ALL of the customer's boats in this provider: they feed both
 * the name match (chooseExistingBoat) and the established-customer gate
 * (hasEstablishedBoat). Pure, no I/O.
 */
export function boatLookupPlan(
  leadBoatId: string | null,
  providerOwnerUserId: string,
  customer: { customerId: string | null; customerEmail: string | null | undefined },
): BoatLookup[] {
  const plan: BoatLookup[] = [];
  // boats.id is a uuid: anything else cannot match, and sending it would only
  // make PostgREST error (which the caller treats as fail-closed).
  if (leadBoatId && UUID_RE.test(leadBoatId)) plan.push({ kind: 'id', id: leadBoatId, providerOwnerUserId });
  if (customer.customerId) {
    plan.push({ kind: 'by-customer-id', customerId: customer.customerId, providerOwnerUserId });
  }
  const email = (customer.customerEmail ?? '').trim();
  if (email) {
    plan.push({ kind: 'by-customer-email', emailPattern: escapeIlikeLiteral(email), providerOwnerUserId });
  }
  return plan;
}

/** Drop rows the lookups should not have returned (another provider, or an email
 *  that is not the submitted one) and de-duplicate by id. Defense in depth: the
 *  queries already filter, this keeps the decision correct on its own. */
export function customerBoatsInProvider(
  rows: { byCustomerId: MatchableBoat[]; byCustomerEmail: MatchableBoat[] },
  providerOwnerUserId: string,
  customerEmail: string | null | undefined,
): MatchableBoat[] {
  const seen = new Set<string>();
  const out: MatchableBoat[] = [];
  const add = (b: MatchableBoat) => {
    if (!b || seen.has(b.id) || b.provider_id !== providerOwnerUserId) return;
    seen.add(b.id);
    out.push(b);
  };
  rows.byCustomerId.forEach(add);
  rows.byCustomerEmail.filter((b) => emailsMatch(b.customer_email, customerEmail)).forEach(add);
  return out;
}

/**
 * The existing boat this order attaches to, or null for a new lead boat.
 *   1. The `leadBoatId` row, only when it is in this provider AND carries the
 *      submitted email (a lead with no email does not match).
 *   2. Else one of the customer's boats in this provider with exactly the
 *      submitted name (plain string equality: the name is never a filter), a
 *      writable lead first, else an established boat.
 */
export function chooseExistingBoat(args: {
  idRow: MatchableBoat | null;
  customerBoats: MatchableBoat[];
  boatName: string | null | undefined;
  customerEmail: string | null | undefined;
  providerOwnerUserId: string;
}): MatchableBoat | null {
  const { idRow, customerBoats, boatName, customerEmail, providerOwnerUserId } = args;
  if (
    idRow &&
    idRow.provider_id === providerOwnerUserId &&
    emailsMatch(idRow.customer_email, customerEmail)
  ) {
    return idRow;
  }
  const name = boatName ?? '';
  if (!name) return null;
  const named = customerBoats.filter((b) => b.provider_id === providerOwnerUserId && (b.name ?? '') === name);
  return named.find(isWritableLead) ?? named[0] ?? null;
}

/** Whether any of the customer's boats in this provider is established. */
export function hasEstablishedBoat(customerBoats: MatchableBoat[]): boolean {
  return customerBoats.some((b) => !isWritableLead(b));
}

/** The service_orders columns the committed-order checks read. */
export const ORDER_CHECK_SELECT = 'id, boat_id, status, stripe_customer_id, stripe_payment_method_id';

export interface CheckedOrder {
  id?: string;
  boat_id?: string | null;
  status: string | null;
  stripe_customer_id?: string | null;
  stripe_payment_method_id?: string | null;
}

/** Statuses Pro gives an order once the operator has taken it on. */
export const COMMITTED_ORDER_STATUSES = ['confirmed', 'in_progress', 'completed'];

/** An order that makes its boat / customer a real customer: confirmed,
 *  in progress or completed in Pro, or a card was saved on it (the webhook
 *  stamps stripe_payment_method_id on setup_intent.succeeded). */
export function isCommittedOrder(order: CheckedOrder): boolean {
  return COMMITTED_ORDER_STATUSES.includes(order.status ?? '') || !!order.stripe_payment_method_id;
}

/** Flag every boat that has a committed order (see isWritableLead). */
export function markCommittedBoats<T extends MatchableBoat>(boats: T[], orders: CheckedOrder[]): T[] {
  const committed = new Set(orders.filter(isCommittedOrder).map((o) => o.boat_id).filter(Boolean) as string[]);
  return boats.map((b) => (committed.has(b.id) ? { ...b, has_committed_order: true } : b));
}

export type IntakeHold = 'established_boat' | 'established_customer' | 'existing_stripe_customer';

const UNFINISHED_CHECKOUT_STATUSES = ['pending', 'pending_review'];

/**
 * Whether the existing customers row (keyed by email, with NO tenant column, so
 * shared by every provider) is someone's established customer, and so must not
 * be written by an anonymous request. In doubt, hold:
 *   * any established boat with ANY provider (by customer_id or email);
 *   * any committed order (isCommittedOrder);
 *   * a stripe_customer_id that this site's own lead flow did not create: the
 *     row is only safe to put a SetupIntent on when at least one earlier order
 *     carries that same Stripe customer and every non-cancelled earlier order is
 *     an unfinished checkout of it (pending / pending_review, no card saved).
 *     That is the retry after a failed card step. Anything else holds.
 */
export function customerGate(args: {
  customer: { stripe_customer_id?: string | null } | null;
  boatsAnyProvider: MatchableBoat[];
  orders: CheckedOrder[];
}): IntakeHold | null {
  const { customer, boatsAnyProvider, orders } = args;
  if (!customer) return null;
  if (boatsAnyProvider.some((b) => !isWritableLead(b))) return 'established_customer';
  if (orders.some(isCommittedOrder)) return 'established_customer';
  const stripeId = customer.stripe_customer_id;
  if (stripeId) {
    const createdHere = orders.some((o) => o.stripe_customer_id === stripeId);
    const allUnfinished = orders
      .filter((o) => o.status !== 'cancelled')
      .every((o) =>
        UNFINISHED_CHECKOUT_STATUSES.includes(o.status ?? '') &&
        !o.stripe_payment_method_id &&
        o.stripe_customer_id === stripeId);
    if (!createdHere || !allUnfinished) return 'existing_stripe_customer';
  }
  return null;
}

function blank(v: unknown): boolean {
  return v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
}

/**
 * Fill-blanks-only patch for an existing row: a submitted value is written only
 * where the stored value is empty. `conflicts` lists the keys where both are set
 * and differ (trimmed, case-insensitive), which the caller records on the order
 * as metadata.proposed_customer instead of writing.
 */
export function fillBlanks(
  existing: Record<string, unknown> | null | undefined,
  submitted: Record<string, unknown>,
): { patch: Record<string, unknown>; conflicts: string[] } {
  const patch: Record<string, unknown> = {};
  const conflicts: string[] = [];
  for (const [k, v] of Object.entries(submitted)) {
    if (blank(v)) continue;
    const cur = existing?.[k];
    if (blank(cur)) patch[k] = v;
    else if (String(cur).trim().toLowerCase() !== String(v).trim().toLowerCase()) conflicts.push(k);
  }
  return { patch, conflicts };
}

export interface IntakeDecision {
  /** Why the order is held, or null for the normal flow. */
  hold: IntakeHold | null;
  /** Order goes to pending_review. */
  requiresReview: boolean;
  /** May write the customers row's name / phone / birthday (an existing row:
   *  blank fields only, see fillBlanks). */
  writeCustomerProfile: boolean;
  /** May write the billing address (an existing one: blank fields only). */
  writeBillingAddress: boolean;
  /** May touch Stripe (retrieve/create the Stripe customer, create a SetupIntent). */
  useStripe: boolean;
  /** May create service_schedules / customer_services rows. */
  createServiceRows: boolean;
}

/**
 * What a public submission may do. A held order (established boat, or an
 * existing customer who already has an established boat here) never writes the
 * customer's profile or billing address, never touches Stripe (no SetupIntent on
 * an existing customer's Stripe record, so no card is attached to it and
 * auto-charge is never switched on by an anonymous request), and waits for
 * review with no service_schedules / customer_services rows.
 */
export function decideIntake(args: {
  matchedBoat: MatchableBoat | null;
  /** customerGate()'s result, or 'established_customer' when the customer has
   *  an established boat in this provider (hasEstablishedBoat). */
  customerHold: IntakeHold | null;
  baseRequiresReview: boolean;
}): IntakeDecision {
  const hold: IntakeHold | null = args.matchedBoat && !isWritableLead(args.matchedBoat)
    ? 'established_boat'
    : args.customerHold;
  if (hold) {
    return {
      hold, requiresReview: true, writeCustomerProfile: false, writeBillingAddress: false,
      useStripe: false, createServiceRows: false,
    };
  }
  return {
    hold: null, requiresReview: args.baseRequiresReview, writeCustomerProfile: true,
    writeBillingAddress: true, useStripe: true, createServiceRows: true,
  };
}

/** Fields the operator owns; never proposed from a public form (as in Pro). */
const NEVER_PROPOSED = new Set(['customer_id', 'provider_id', 'is_active', 'stripe_customer_id']);

export type BoatWrite =
  | { action: 'insert'; row: Record<string, unknown> }
  | { action: 'update'; id: string; patch: Record<string, unknown> }
  | { action: 'attach'; id: string; proposedBoat: Record<string, unknown> };

/**
 * The boat write for this order.
 *   * No match: insert a new LEAD boat (client_status 'pending', like Pro's
 *     intake), so a retry after a failed card step matches it as a lead.
 *   * Writable lead: update it, but never re-stamp provider_id or customer_id
 *     when they are already set to a different value. A lead marked lost comes
 *     back as a lead ('pending'), as in Pro.
 *   * Established boat: no write. The order attaches to it and the submitted
 *     fields become metadata.proposed_boat.
 */
export function planBoatWrite(existing: MatchableBoat | null, boatData: Record<string, unknown>): BoatWrite {
  if (!existing) return { action: 'insert', row: { ...boatData, client_status: 'pending' } };
  if (!isWritableLead(existing)) {
    const proposedBoat: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(boatData)) {
      if (!NEVER_PROPOSED.has(k)) proposedBoat[k] = v;
    }
    return { action: 'attach', id: existing.id, proposedBoat };
  }
  const patch: Record<string, unknown> = { ...boatData };
  if (existing.provider_id && existing.provider_id !== boatData.provider_id) delete patch.provider_id;
  if (existing.customer_id && existing.customer_id !== boatData.customer_id) delete patch.customer_id;
  if (existing.client_status === 'cancelled') patch.client_status = 'pending';
  return { action: 'update', id: existing.id, patch };
}

/** The submitted contact + billing values a held order did not write, kept on
 *  the order as metadata.proposed_customer for the operator. */
export function proposedCustomer(formData: Record<string, any>): Record<string, unknown> {
  return {
    name: formData.customerName ?? null,
    email: formData.customerEmail ?? null,
    phone: formData.customerPhone ?? null,
    birthday: formData.customerBirthday || null,
    billing_address: {
      street: formData.billingAddress ?? null,
      city: formData.billingCity ?? null,
      state: formData.billingState ?? null,
      zip: formData.billingZip || null,
    },
  };
}

/** Order metadata for a lead-path order whose submitted contact details
 *  differ from the stored, non-empty ones (which were kept). */
export function withProposedCustomer(
  metadata: Record<string, unknown> | null | undefined,
  proposed: Record<string, unknown>,
): Record<string, unknown> {
  return { ...(metadata ?? {}), proposed_customer: proposed };
}

/** Order metadata for a held order (merged over any existing metadata). */
export function withIntakeHoldMetadata(
  metadata: Record<string, unknown> | null | undefined,
  hold: IntakeHold,
  extras: { proposedBoat?: Record<string, unknown> | null; proposedCustomer?: Record<string, unknown> | null },
): Record<string, unknown> {
  return {
    ...(metadata ?? {}),
    intake_hold: hold,
    ...(extras.proposedBoat ? { proposed_boat: extras.proposedBoat } : {}),
    ...(extras.proposedCustomer ? { proposed_customer: extras.proposedCustomer } : {}),
  };
}
