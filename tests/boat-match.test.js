/**
 * Unit tests for the pure boat-match / intake decision used by the
 * create-payment-intent edge function (a PUBLIC endpoint: Turnstile only). The
 * edge fn itself is Deno + Stripe + supabase, so the decision is extracted into
 * supabase/functions/_shared/boat-match.ts and tested here. Rules mirror Pro's
 * hosted intake (lib/hosted-order.ts): only a LEAD boat is writable, a
 * leadBoatId match needs the submitted email, every lookup is provider-scoped.
 */
import { describe, it, expect } from 'vitest';
import {
  normalizeLeadBoatId,
  boatLookupPlan,
  isWritableLead,
  emailsMatch,
  escapeIlikeLiteral,
  customerBoatsInProvider,
  chooseExistingBoat,
  hasEstablishedBoat,
  decideIntake,
  planBoatWrite,
  proposedCustomer,
  withIntakeHoldMetadata,
  isCommittedOrder,
  markCommittedBoats,
  customerGate,
  fillBlanks,
} from '../supabase/functions/_shared/boat-match.ts';

const PROVIDER = '11111111-1111-1111-1111-111111111111';
const OTHER_PROVIDER = '22222222-2222-2222-2222-222222222222';
const BOAT_ID = '33333333-3333-3333-3333-333333333333';
const CUSTOMER_ID = '44444444-4444-4444-4444-444444444444';
const EMAIL = 'pat@example.com';

const boat = (over = {}) => ({
  id: BOAT_ID, name: 'Raindancer', provider_id: PROVIDER, customer_id: null,
  customer_email: EMAIL, client_status: 'pending', lead_lost_at: null, stripe_customer_id: null,
  ...over,
});

describe('normalizeLeadBoatId', () => {
  it('returns null for absent / empty / non-string values', () => {
    expect(normalizeLeadBoatId(undefined)).toBeNull();
    expect(normalizeLeadBoatId(null)).toBeNull();
    expect(normalizeLeadBoatId('')).toBeNull();
    expect(normalizeLeadBoatId('   ')).toBeNull();
    expect(normalizeLeadBoatId(42)).toBeNull();
  });

  it('trims and returns a real id', () => {
    expect(normalizeLeadBoatId('  boat-123 ')).toBe('boat-123');
  });
});

describe('isWritableLead (each client_status)', () => {
  it.each([
    ['pending', null, true],
    ['pending', '2026-12-01T00:00:00Z', true],
    ['cancelled', '2026-12-01T00:00:00Z', true],
    ['cancelled', null, false],
    ['active_sub', null, false],
    ['active_onetime', null, false],
    ['paused', null, false],
    [null, null, false],
    [null, '2026-12-01T00:00:00Z', false],
    ['active_sub', '2026-12-01T00:00:00Z', false],
  ])('client_status=%s lead_lost_at=%s ⇒ writable %s', (client_status, lead_lost_at, expected) => {
    expect(isWritableLead({ client_status, lead_lost_at })).toBe(expected);
  });
});

describe('emailsMatch', () => {
  it('matches trimmed and case-insensitive', () => {
    expect(emailsMatch(' Pat@Example.COM ', 'pat@example.com')).toBe(true);
  });
  it('a mismatch, a NULL or an empty side never matches', () => {
    expect(emailsMatch('pat@example.com', 'sam@example.com')).toBe(false);
    expect(emailsMatch(null, 'pat@example.com')).toBe(false);
    expect(emailsMatch('', '')).toBe(false);
    expect(emailsMatch(undefined, undefined)).toBe(false);
  });
});

describe('escapeIlikeLiteral', () => {
  it('escapes LIKE wildcards and backslash so the email matches only itself', () => {
    expect(escapeIlikeLiteral('a_b%c\\d@x.com')).toBe('a\\_b\\%c\\\\d@x.com');
    expect(escapeIlikeLiteral('%')).toBe('\\%');
  });
});

describe('boatLookupPlan', () => {
  it('with a leadBoatId: provider-scoped id lookup first, then the customer lookups', () => {
    expect(boatLookupPlan(BOAT_ID, PROVIDER, { customerId: CUSTOMER_ID, customerEmail: EMAIL })).toEqual([
      { kind: 'id', id: BOAT_ID, providerOwnerUserId: PROVIDER },
      { kind: 'by-customer-id', customerId: CUSTOMER_ID, providerOwnerUserId: PROVIDER },
      { kind: 'by-customer-email', emailPattern: EMAIL, providerOwnerUserId: PROVIDER },
    ]);
  });

  it('without a leadBoatId or customers row: the email lookup only', () => {
    expect(boatLookupPlan(null, PROVIDER, { customerId: null, customerEmail: EMAIL })).toEqual([
      { kind: 'by-customer-email', emailPattern: EMAIL, providerOwnerUserId: PROVIDER },
    ]);
  });

  it('every lookup is scoped to the resolved provider', () => {
    const plan = boatLookupPlan(BOAT_ID, PROVIDER, { customerId: CUSTOMER_ID, customerEmail: EMAIL });
    expect(plan.length).toBe(3);
    for (const step of plan) expect(step.providerOwnerUserId).toBe(PROVIDER);
  });

  it('a non-uuid leadBoatId is never sent as a filter', () => {
    const plan = boatLookupPlan('boat-123),or(id.neq.0', PROVIDER, { customerId: null, customerEmail: EMAIL });
    expect(plan.some((s) => s.kind === 'id')).toBe(false);
  });

  it('the email is passed as an escaped ilike value, never as a filter string', () => {
    const tricky = 'x%,or(provider_id.neq.0)@e.com';
    const [step] = boatLookupPlan(null, PROVIDER, { customerId: null, customerEmail: tricky });
    expect(step).toEqual({ kind: 'by-customer-email', emailPattern: 'x\\%,or(provider\\_id.neq.0)@e.com', providerOwnerUserId: PROVIDER });
  });

  it('no email ⇒ no email lookup', () => {
    expect(boatLookupPlan(null, PROVIDER, { customerId: null, customerEmail: '  ' })).toEqual([]);
  });
});

describe('customerBoatsInProvider', () => {
  it('drops another provider, drops an email mismatch, de-duplicates', () => {
    const a = boat({ id: 'a' });
    const foreign = boat({ id: 'f', provider_id: OTHER_PROVIDER });
    const wrongEmail = boat({ id: 'w', customer_email: 'sam@example.com' });
    const out = customerBoatsInProvider(
      { byCustomerId: [a, foreign], byCustomerEmail: [a, wrongEmail, boat({ id: 'b', customer_email: 'PAT@example.com' })] },
      PROVIDER, EMAIL,
    );
    expect(out.map((b) => b.id)).toEqual(['a', 'b']);
  });
});

describe('chooseExistingBoat', () => {
  const base = { customerBoats: [], boatName: 'Raindancer', customerEmail: EMAIL, providerOwnerUserId: PROVIDER };

  it('leadBoatId row with a matching email (any case) is used', () => {
    const idRow = boat({ customer_email: ' PAT@Example.com' });
    expect(chooseExistingBoat({ ...base, idRow })).toBe(idRow);
  });

  it('leadBoatId row with a different email does not match', () => {
    expect(chooseExistingBoat({ ...base, idRow: boat({ customer_email: 'sam@example.com' }) })).toBeNull();
  });

  it('a pending lead with NULL customer_email does not match by id (a new lead is created)', () => {
    expect(chooseExistingBoat({ ...base, idRow: boat({ customer_email: null }) })).toBeNull();
  });

  it('leadBoatId row from another provider never matches', () => {
    expect(chooseExistingBoat({ ...base, idRow: boat({ provider_id: OTHER_PROVIDER }) })).toBeNull();
  });

  it('an unmatched id falls back to the customer boats by exact name', () => {
    const named = boat({ id: 'n' });
    expect(chooseExistingBoat({ ...base, idRow: boat({ customer_email: null }), customerBoats: [named] })).toBe(named);
  });

  it('prefers a writable lead over an established boat with the same name', () => {
    const established = boat({ id: 'e', client_status: 'active_sub' });
    const lead = boat({ id: 'l', client_status: 'pending' });
    expect(chooseExistingBoat({ ...base, idRow: null, customerBoats: [established, lead] })).toBe(lead);
  });

  it('returns the established boat when it is the only match', () => {
    const established = boat({ id: 'e', client_status: 'active_onetime' });
    expect(chooseExistingBoat({ ...base, idRow: null, customerBoats: [established] })).toBe(established);
  });

  it('names are compared literally: filter-injection text matches only itself', () => {
    const injection = 'Sea),or(provider_id.neq.0';
    const other = boat({ id: 'o', name: 'Sea' });
    expect(chooseExistingBoat({ ...base, idRow: null, boatName: injection, customerBoats: [other] })).toBeNull();
    const exact = boat({ id: 'x', name: injection });
    expect(chooseExistingBoat({ ...base, idRow: null, boatName: injection, customerBoats: [other, exact] })).toBe(exact);
  });

  it('name match is exact (case-sensitive), like the old eq filter', () => {
    expect(chooseExistingBoat({ ...base, idRow: null, boatName: 'raindancer', customerBoats: [boat()] })).toBeNull();
  });

  it('ignores a candidate from another provider even if passed in', () => {
    expect(chooseExistingBoat({ ...base, idRow: null, customerBoats: [boat({ provider_id: OTHER_PROVIDER })] })).toBeNull();
  });
});

describe('decideIntake', () => {
  it('no match, new customer: normal flow (Stripe, profile, address, service rows)', () => {
    expect(decideIntake({ matchedBoat: null, customerHold: null, baseRequiresReview: false })).toEqual({
      hold: null, requiresReview: false, writeCustomerProfile: true, writeBillingAddress: true,
      useStripe: true, createServiceRows: true,
    });
  });

  it('a writable lead keeps the normal flow and the base review flag', () => {
    const d = decideIntake({ matchedBoat: boat(), customerHold: null, baseRequiresReview: true });
    expect(d.hold).toBeNull();
    expect(d.requiresReview).toBe(true);
    expect(d.useStripe).toBe(true);
  });

  it.each(['active_sub', 'active_onetime', 'paused', null])('established boat (%s) ⇒ held: review, no writes, no Stripe', (status) => {
    expect(decideIntake({ matchedBoat: boat({ client_status: status }), customerHold: null, baseRequiresReview: false })).toEqual({
      hold: 'established_boat', requiresReview: true, writeCustomerProfile: false, writeBillingAddress: false,
      useStripe: false, createServiceRows: false,
    });
  });

  it('a customer with an established boat elsewhere ⇒ held even for a new boat', () => {
    const d = decideIntake({ matchedBoat: null, customerHold: 'established_customer', baseRequiresReview: false });
    expect(d.hold).toBe('established_customer');
    expect(d.writeCustomerProfile).toBe(false);
    expect(d.useStripe).toBe(false);
  });
});

describe('hasEstablishedBoat', () => {
  it('true when any boat is not a lead', () => {
    expect(hasEstablishedBoat([boat(), boat({ client_status: 'cancelled' })])).toBe(true);
    expect(hasEstablishedBoat([boat(), boat({ client_status: 'cancelled', lead_lost_at: '2026-01-01' })])).toBe(false);
    expect(hasEstablishedBoat([])).toBe(false);
  });
});

describe('planBoatWrite', () => {
  const boatData = {
    customer_id: CUSTOMER_ID, provider_id: PROVIDER, name: 'Raindancer', make: 'Catalina',
    customer_email: EMAIL, customer_phone: '5105550100', is_active: true, length: 36,
  };

  it('no match ⇒ insert a new pending lead', () => {
    expect(planBoatWrite(null, boatData)).toEqual({ action: 'insert', row: { ...boatData, client_status: 'pending' } });
  });

  it('established boat ⇒ attach, no write; proposed_boat omits operator-owned fields', () => {
    const w = planBoatWrite(boat({ client_status: 'active_sub' }), { ...boatData, stripe_customer_id: 'cus_x' });
    expect(w.action).toBe('attach');
    expect(w.id).toBe(BOAT_ID);
    expect(w.proposedBoat).toEqual({
      name: 'Raindancer', make: 'Catalina', customer_email: EMAIL, customer_phone: '5105550100', length: 36,
    });
  });

  it('a lead ⇒ update with the submitted fields', () => {
    const w = planBoatWrite(boat(), boatData);
    expect(w).toEqual({ action: 'update', id: BOAT_ID, patch: boatData });
  });

  it('a lead never has a different provider_id or customer_id re-stamped', () => {
    const w = planBoatWrite(boat({ provider_id: OTHER_PROVIDER, customer_id: 'someone-else' }), boatData);
    expect(w.action).toBe('update');
    expect(w.patch).not.toHaveProperty('provider_id');
    expect(w.patch).not.toHaveProperty('customer_id');
  });

  it('a lead with customer_id unset gets it', () => {
    const w = planBoatWrite(boat({ customer_id: null }), boatData);
    expect(w.patch.customer_id).toBe(CUSTOMER_ID);
  });

  it('a lead marked lost comes back as pending', () => {
    const w = planBoatWrite(boat({ client_status: 'cancelled', lead_lost_at: '2026-01-01' }), boatData);
    expect(w.patch.client_status).toBe('pending');
  });
});

describe('held-order metadata', () => {
  it('keeps existing metadata and adds intake_hold, proposed_boat, proposed_customer', () => {
    const form = {
      customerName: 'Pat', customerEmail: EMAIL, customerPhone: '510', customerBirthday: '',
      billingAddress: '1 Dock St', billingCity: 'Berkeley', billingState: 'CA', billingZip: '94710',
    };
    const md = withIntakeHoldMetadata({ payment_preference: 'invoice' }, 'established_boat', {
      proposedBoat: { name: 'Raindancer' }, proposedCustomer: proposedCustomer(form),
    });
    expect(md).toEqual({
      payment_preference: 'invoice',
      intake_hold: 'established_boat',
      proposed_boat: { name: 'Raindancer' },
      proposed_customer: {
        name: 'Pat', email: EMAIL, phone: '510', birthday: null,
        billing_address: { street: '1 Dock St', city: 'Berkeley', state: 'CA', zip: '94710' },
      },
    });
  });

  it('omits proposed_boat when there is none (new boat for an established customer)', () => {
    const md = withIntakeHoldMetadata(null, 'established_customer', { proposedBoat: null, proposedCustomer: null });
    expect(md).toEqual({ intake_hold: 'established_customer' });
  });
});

describe('committed orders', () => {
  it('confirmed / in_progress / completed or a saved card is committed', () => {
    for (const status of ['confirmed', 'in_progress', 'completed']) expect(isCommittedOrder({ status })).toBe(true);
    expect(isCommittedOrder({ status: 'pending', stripe_payment_method_id: 'pm_1' })).toBe(true);
    expect(isCommittedOrder({ status: 'pending' })).toBe(false);
    expect(isCommittedOrder({ status: 'pending_review' })).toBe(false);
    expect(isCommittedOrder({ status: 'cancelled' })).toBe(false);
  });

  it('a pending boat with a committed order is not a writable lead', () => {
    const [marked, other] = markCommittedBoats([boat({ id: 'a' }), boat({ id: 'b' })], [{ boat_id: 'a', status: 'completed' }]);
    expect(isWritableLead(marked)).toBe(false);
    expect(isWritableLead(other)).toBe(true);
    expect(planBoatWrite(marked, { name: 'x' }).action).toBe('attach');
  });
});

describe('customerGate (shared customers row)', () => {
  const OTHER = boat({ provider_id: OTHER_PROVIDER, client_status: 'active_sub' });
  it('no existing row: never held', () => {
    expect(customerGate({ customer: null, boatsAnyProvider: [OTHER], orders: [] })).toBeNull();
  });
  it('an established boat with ANY provider holds', () => {
    expect(customerGate({ customer: {}, boatsAnyProvider: [OTHER], orders: [] })).toBe('established_customer');
  });
  it('a committed order holds', () => {
    expect(customerGate({ customer: {}, boatsAnyProvider: [], orders: [{ status: 'confirmed' }] })).toBe('established_customer');
  });
  it('a Stripe id with no order from this flow holds', () => {
    expect(customerGate({ customer: { stripe_customer_id: 'cus_1' }, boatsAnyProvider: [], orders: [] })).toBe('existing_stripe_customer');
    expect(customerGate({ customer: { stripe_customer_id: 'cus_1' }, boatsAnyProvider: [], orders: [{ status: 'pending', stripe_customer_id: 'cus_2' }] })).toBe('existing_stripe_customer');
  });
  it('a Stripe id plus another live order (not an unfinished checkout of it) holds', () => {
    expect(customerGate({
      customer: { stripe_customer_id: 'cus_1' }, boatsAnyProvider: [],
      orders: [{ status: 'pending', stripe_customer_id: 'cus_1' }, { status: 'pending_review', stripe_customer_id: null }],
    })).toBe('existing_stripe_customer');
  });
  it('a retry of an unfinished checkout of the same Stripe customer is allowed (cancelled orders ignored)', () => {
    expect(customerGate({
      customer: { stripe_customer_id: 'cus_1' }, boatsAnyProvider: [boat()],
      orders: [{ status: 'pending', stripe_customer_id: 'cus_1' }, { status: 'cancelled', stripe_customer_id: 'cus_9' }],
    })).toBeNull();
  });
  it('no Stripe id, only leads, no committed orders: not held', () => {
    expect(customerGate({ customer: { stripe_customer_id: null }, boatsAnyProvider: [boat()], orders: [{ status: 'pending' }] })).toBeNull();
  });
});

describe('fillBlanks', () => {
  it('fills only blank stored values and reports differing non-empty ones', () => {
    expect(fillBlanks({ name: 'Pat Real', phone: '', birthday: null }, { name: 'Pat X', phone: '510', birthday: '' })).toEqual({
      patch: { phone: '510' }, conflicts: ['name'],
    });
  });
  it('same value (case / whitespace) is not a conflict', () => {
    expect(fillBlanks({ name: 'Pat Real ' }, { name: 'pat real' })).toEqual({ patch: {}, conflicts: [] });
  });
});
