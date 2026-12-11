import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(
  path.join(here, '../supabase/functions/create-payment-intent/index.ts'),
  'utf8',
);

/**
 * Source-text guards for the public-intake overwrite fix (the edge function is
 * Deno and cannot be imported; same convention as the other
 * create-payment-intent-*.test.ts files). The decision itself is unit-tested in
 * boat-match.test.js.
 */
describe('create-payment-intent public intake', () => {
  it('never interpolates request text into a PostgREST .or() filter', () => {
    const orCalls = source.match(/\.or\(`[^`]*`\)/g) ?? [];
    for (const call of orCalls) {
      expect(call, call).not.toMatch(/formData|boatName|customerEmail|customer\.id/);
    }
    expect(source).not.toContain('name.eq.${formData.boatName}');
  });

  it('every candidate boat lookup is provider-scoped and selects the match columns', () => {
    const loop = source.slice(source.indexOf('for (const lookup of boatLookupPlan('), source.indexOf('const candidateIds ='));
    const lookups = loop.match(/from\('boats'\)\.select\(BOAT_MATCH_SELECT\)[\s\S]*?\.limit\(/g) ?? [];
    expect(lookups.length).toBe(3);
    for (const l of lookups) expect(l).toMatch(/\.eq\('provider_id', lookup\.providerOwnerUserId\)/);
  });

  it('a boat update is provider-scoped and comes from planBoatWrite', () => {
    expect(source).toContain(".update(write.patch).eq('id', write.id).eq('provider_id', providerOwnerUserId)");
    expect(source).not.toMatch(/\.update\(boatData\)/);
  });

  it('held orders skip Stripe, the profile/address overwrite and the service rows', () => {
    expect(source).toMatch(/if \(intake\.useStripe\) \{[\s\S]*?stripe\.customers\.retrieve/);
    expect(source).toMatch(/if \(intake\.writeBillingAddress\) \{[\s\S]*?from\('addresses'\)/);
    expect(source).toMatch(/if \(!existingCustomer\) \{[\s\S]*?from\('customers'\)\.upsert[\s\S]*?\} else if \(intake\.writeCustomerProfile\) \{[\s\S]*?fillBlanks\(existingCustomer/);
    expect(source).toMatch(/if \(intake\.createServiceRows\) \{[\s\S]*?from\('customer_services'\)\.insert/);
    expect(source).toMatch(/!requiresReview && intake\.createServiceRows/);
  });

  it('a held order returns before any SetupIntent is created', () => {
    const heldBranch = source.indexOf('if (isInvoice || intake.hold) {');
    const setupIntent = source.indexOf('stripe.setupIntents.create(');
    expect(heldBranch).toBeGreaterThan(0);
    expect(setupIntent).toBeGreaterThan(heldBranch);
  });

  it('stores the submitted values on the order as proposed_boat / proposed_customer', () => {
    expect(source).toContain('withIntakeHoldMetadata(orderData.metadata, intake.hold');
    expect(source).toContain('proposedCustomer(formData)');
  });

  it('boat lookup errors fail closed rather than looking like a new customer', () => {
    const block = source.slice(source.indexOf('for (const lookup of boatLookupPlan('), source.indexOf('const existingBoat ='));
    // 3 boat lookups + the committed-order read, and the 3 customer-gate reads.
    expect((block.match(/if \(error\) throw error/g) ?? []).length).toBe(4);
    expect(block).toContain('if (anyByIdError) throw anyByIdError');
    expect(block).toContain('if (anyByEmailError) throw anyByEmailError');
    expect(block).toContain('if (customerOrdersError) throw customerOrdersError');
  });

  it('the provider lookup never puts a non-uuid request id into its .or() filter', () => {
    const fn = source.slice(source.indexOf('async findEligibleOwnerById('), source.indexOf('async findSoleEligibleOwner('));
    expect(fn.indexOf('if (!isUuidValue(id)) return null')).toBeGreaterThan(-1);
    expect(fn.indexOf('if (!isUuidValue(id)) return null')).toBeLessThan(fn.indexOf('.or(`'));
  });
});

// ── Behavior, through the real handler (fake Supabase / Stripe / fetch) ──
import { afterEach } from 'vitest';
import { calculateCanonicalQuote } from '../supabase/functions/_shared/checkout-quote.ts';
import {
  filterValue,
  loadCreatePaymentIntent,
  PROVIDER_OWNER,
  type DbCall,
  type Harness,
} from './helpers/create-payment-intent-harness';

const LEAD_ID = '55555555-5555-4555-8555-555555555555';
const EST_ID = '66666666-6666-4666-8666-666666666666';

function form(overrides: Record<string, unknown> = {}): Record<string, any> {
  const f: Record<string, any> = {
    boatName: 'Raindancer II', boatLength: '36', boatMake: 'Catalina', boatModel: '36',
    marinaName: 'Berkeley Marina', dock: 'K', slipNumber: '12',
    customerName: 'Pat Example', customerEmail: 'pat@example.com', customerPhone: '5105550100',
    billingAddress: '1 Main St', billingCity: 'Berkeley', billingState: 'CA', billingZip: '94710',
    serviceInterval: 'bimonthly', customerNotes: '', service: 'Cleaning & Anodes', promoCode: '',
    websiteUrl: '', turnstileToken: 'token',
    serviceDetails: {
      serviceName: 'Cleaning & Anodes', boatLength: '36', boatType: 'sailboat', hullType: 'monohull',
      frequency: 'bimonthly', propellerCount: '1', paintAge: '', lastCleaned: '', anodeCount: '0', includesAnodes: false,
    },
    authorization: {
      typedName: 'Pat Example', agreedToTerms: true, agreedToCharge: true, termsVersion: '2026-10-21',
      recurringTermsVersion: '2026-10-21', isRecurring: true, authorizedAt: '2026-10-17T12:00:00.000Z',
      userAgent: 'vitest', referer: null,
    },
    ...overrides,
  };
  f.quote = calculateCanonicalQuote(f, {});
  return f;
}

const boatRow = (over: Record<string, unknown> = {}) => ({
  id: EST_ID, name: 'Raindancer II', provider_id: PROVIDER_OWNER, customer_id: 'cust-1',
  customer_email: 'pat@example.com', client_status: 'active_sub', lead_lost_at: null,
  stripe_customer_id: 'cus_existing', ...over,
});

interface World {
  customer?: Record<string, unknown> | null;
  idBoat?: Record<string, unknown> | null;
  boatsByCustomerId?: Record<string, unknown>[];
  boatsByEmail?: Record<string, unknown>[];
  /** Cross-provider customer-gate reads (no provider filter). */
  anyBoatsById?: Record<string, unknown>[];
  anyBoatsByEmail?: Record<string, unknown>[];
  /** service_orders on the candidate boats / of the customer. */
  boatOrders?: Record<string, unknown>[];
  customerOrders?: Record<string, unknown>[];
  address?: Record<string, unknown> | null;
}

function responder(world: World) {
  return (call: DbCall) => {
    if (call.table === 'customers' && call.op === 'select') return { data: world.customer ?? null };
    if (call.table === 'addresses' && call.op === 'select') return { data: world.address ?? null };
    if (call.table === 'boats' && call.op === 'select') {
      const scoped = filterValue(call, 'eq', 'provider_id') !== undefined;
      if (filterValue(call, 'eq', 'id') !== undefined) return { data: world.idBoat ?? null };
      if (filterValue(call, 'eq', 'customer_id') !== undefined) {
        return { data: scoped ? world.boatsByCustomerId ?? [] : world.anyBoatsById ?? [] };
      }
      if (filterValue(call, 'ilike', 'customer_email') !== undefined) {
        return { data: scoped ? world.boatsByEmail ?? [] : world.anyBoatsByEmail ?? [] };
      }
    }
    if (call.table === 'service_orders' && call.op === 'select' && call.columns?.includes('stripe_payment_method_id')) {
      if (call.filters.some((f) => f[0] === 'in' && f[1] === 'boat_id')) return { data: world.boatOrders ?? [] };
      if (filterValue(call, 'eq', 'customer_id') !== undefined) return { data: world.customerOrders ?? [] };
    }
    return undefined;
  };
}

let harness: Harness | null = null;
afterEach(() => { harness?.cleanup(); harness = null; });
async function load(world: World) {
  harness = await loadCreatePaymentIntent({ db: responder(world) });
  return harness;
}
const nonSelect = (h: Harness, table: string) => h.db.writes(table);

describe('public intake: established boat (active customer reorders)', () => {
  it('attaches the order for review and writes nothing about the boat or customer', async () => {
    const existing = { id: 'cust-1', email: 'pat@example.com', name: 'Pat Real', phone: '000', stripe_customer_id: 'cus_existing' };
    const h = await load({ customer: existing, boatsByCustomerId: [boatRow()], boatsByEmail: [boatRow()] });
    const res = await h.handle(form({ customerName: 'Pat Example', boatMake: 'Hijacked' }));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ clientSecret: null, intentType: 'none', requiresReview: true });
    expect(nonSelect(h, 'boats')).toHaveLength(0);
    expect(nonSelect(h, 'customers')).toHaveLength(0);
    expect(nonSelect(h, 'addresses')).toHaveLength(0);
    expect(nonSelect(h, 'customer_services')).toHaveLength(0);
    expect(nonSelect(h, 'service_schedules')).toHaveLength(0);
    expect(h.stripe.calls).toHaveLength(0);

    const [order] = h.db.writes('service_orders', 'insert');
    expect(order.payload).toMatchObject({
      boat_id: EST_ID, customer_id: 'cust-1', provider_id: PROVIDER_OWNER,
      status: 'pending_review', requires_review: true,
    });
    expect(order.payload.metadata.intake_hold).toBe('established_boat');
    expect(order.payload.metadata.proposed_boat).toMatchObject({ name: 'Raindancer II', make: 'Hijacked', customer_email: 'pat@example.com' });
    expect(order.payload.metadata.proposed_boat).not.toHaveProperty('provider_id');
    expect(order.payload.metadata.proposed_boat).not.toHaveProperty('customer_id');
    expect(order.payload.metadata.proposed_customer).toMatchObject({ name: 'Pat Example', billing_address: { street: '1 Main St' } });

    const [authRow] = h.db.writes('order_authorizations', 'insert');
    expect(authRow.payload).toMatchObject({ stripe_setup_intent_id: null, stripe_customer_id: null });

    const emails = h.fetches.filter((f) => f.url.startsWith('https://api.resend.com/'));
    expect(emails).toHaveLength(2);
    expect(emails[1].body.subject).toContain('EXISTING CUSTOMER, REVIEW');
  });

  it.each(['active_onetime', 'paused', null])('client_status %s is established too', async (status) => {
    const h = await load({ boatsByEmail: [boatRow({ client_status: status, customer_id: null })] });
    const res = await h.handle(form());
    expect(res.status).toBe(200);
    expect(nonSelect(h, 'boats')).toHaveLength(0);
    expect(h.stripe.named('setupIntents.create')).toHaveLength(0);
  });

  it('a cancelled plan without lead_lost_at is established; a lost lead is writable', async () => {
    let h = await load({ boatsByEmail: [boatRow({ client_status: 'cancelled' })] });
    await h.handle(form());
    expect(nonSelect(h, 'boats')).toHaveLength(0);
    h.cleanup(); harness = null;

    h = await load({ boatsByEmail: [boatRow({ client_status: 'cancelled', lead_lost_at: '2026-11-01' })] });
    await h.handle(form());
    const [upd] = h.db.writes('boats', 'update');
    expect(upd.payload.client_status).toBe('pending');
    expect(h.stripe.named('setupIntents.create')).toHaveLength(1);
  });

  it('an invoice order on an established boat is held the same way', async () => {
    const h = await load({ boatsByEmail: [boatRow()] });
    const f = form({ paymentPreference: 'invoice' });
    f.authorization = {
      ...f.authorization, agreedToCharge: false, recurringTermsVersion: null, agreedToInvoiceTerms: true,
      invoiceTermsVersion: (await import('../supabase/functions/_shared/invoice-terms.ts')).INVOICE_TERMS_VERSION,
    };
    const res = await h.handle(f);
    expect(res.status).toBe(200);
    expect(nonSelect(h, 'boats')).toHaveLength(0);
    expect(h.stripe.calls).toHaveLength(0);
    const [order] = h.db.writes('service_orders', 'insert');
    expect(order.payload.metadata).toMatchObject({ payment_preference: 'invoice', intake_hold: 'established_boat' });
  });
});

describe('public intake: leads and new customers', () => {
  it('brand-new customer: new pending lead boat, normal card flow', async () => {
    const h = await load({});
    const res = await h.handle(form());
    expect(res.status).toBe(200);
    expect(res.body.intentType).toBe('setup');
    const [ins] = h.db.writes('boats', 'insert');
    expect(ins.payload).toMatchObject({ provider_id: PROVIDER_OWNER, client_status: 'pending', stripe_customer_id: 'cus_test_1' });
    expect(h.db.writes('customers', 'upsert')).toHaveLength(1);
    expect(h.db.writes('customer_services', 'insert')).toHaveLength(1);
    const [order] = h.db.writes('service_orders', 'insert');
    expect(order.payload.metadata ?? {}).not.toHaveProperty('intake_hold');
  });

  it('field-capture link: leadBoatId for a pending lead with the same email updates it (provider-scoped)', async () => {
    const lead = boatRow({ id: LEAD_ID, client_status: 'pending', customer_id: null, stripe_customer_id: null, customer_email: 'PAT@example.com', name: 'Boat 1' });
    const h = await load({ idBoat: lead });
    const res = await h.handle(form({ leadBoatId: LEAD_ID }));
    expect(res.status).toBe(200);
    expect(res.body.intentType).toBe('setup');
    const [upd] = h.db.writes('boats', 'update');
    expect(filterValue(upd, 'eq', 'id')).toBe(LEAD_ID);
    expect(filterValue(upd, 'eq', 'provider_id')).toBe(PROVIDER_OWNER);
    expect(upd.payload).toMatchObject({ name: 'Raindancer II', customer_id: 'cust-1', stripe_customer_id: 'cus_test_1' });
    const idLookup = h.db.calls.find((c) => c.table === 'boats' && c.op === 'select' && filterValue(c, 'eq', 'id') === LEAD_ID)!;
    expect(filterValue(idLookup, 'eq', 'provider_id')).toBe(PROVIDER_OWNER);
  });

  it('leadBoatId whose email does not match (or is NULL) is not touched: a new lead is created', async () => {
    for (const email of ['someone@else.com', null]) {
      const h = await load({ idBoat: boatRow({ id: LEAD_ID, client_status: 'pending', customer_email: email }) });
      await h.handle(form({ leadBoatId: LEAD_ID }));
      expect(h.db.writes('boats', 'update')).toHaveLength(0);
      expect(h.db.writes('boats', 'insert')).toHaveLength(1);
      h.cleanup(); harness = null;
    }
  });

  it('a lead is never re-stamped to this provider/customer when set to something else', async () => {
    const lead = boatRow({ client_status: 'pending', customer_id: 'cust-other' });
    const h = await load({ boatsByEmail: [lead] });
    await h.handle(form());
    const [upd] = h.db.writes('boats', 'update');
    expect(upd.payload).not.toHaveProperty('customer_id');
  });

  it('new boat for a customer who already has an established boat: held, lead inserted, no profile overwrite', async () => {
    const existing = { id: 'cust-1', email: 'pat@example.com', stripe_customer_id: 'cus_existing' };
    const h = await load({ customer: existing, boatsByCustomerId: [boatRow({ name: 'Other Boat' })] });
    const res = await h.handle(form());
    expect(res.body).toMatchObject({ intentType: 'none', requiresReview: true });
    expect(h.db.writes('customers')).toHaveLength(0);
    expect(h.db.writes('addresses')).toHaveLength(0);
    expect(h.stripe.calls).toHaveLength(0);
    const [ins] = h.db.writes('boats', 'insert');
    expect(ins.payload.client_status).toBe('pending');
    expect(ins.payload).not.toHaveProperty('stripe_customer_id');
    const [order] = h.db.writes('service_orders', 'insert');
    expect(order.payload.metadata).toMatchObject({ intake_hold: 'established_customer' });
    expect(order.payload.metadata).not.toHaveProperty('proposed_boat');
  });

  it('filter-injection text in the boat name or email never reaches a filter string', async () => {
    const name = 'Sea),or(provider_id.neq.0,name.neq.x';
    const email = 'a_b%c@example.com';
    const h = await load({ boatsByEmail: [boatRow({ name: 'Sea', customer_email: email })] });
    await h.handle(form({ boatName: name, customerEmail: email }));
    const boatSelects = h.db.calls.filter((c) => c.table === 'boats' && c.op === 'select');
    for (const c of boatSelects) {
      expect(c.filters.some((f) => f[0] === 'or')).toBe(false);
      expect(JSON.stringify(c.filters)).not.toContain('Sea)');
      expect(filterValue(c, 'eq', 'provider_id')).toBe(PROVIDER_OWNER);
    }
    const emailLookup = boatSelects.find((c) => filterValue(c, 'ilike', 'customer_email') !== undefined)!;
    expect(filterValue(emailLookup, 'ilike', 'customer_email')).toBe('a\\_b\\%c@example.com');
    // 'Sea' (established) is not the literal name: no match, new lead boat;
    // but the customer has an established boat, so the order is held.
    expect(h.db.writes('boats', 'insert')).toHaveLength(1);
    expect(h.db.writes('boats', 'update')).toHaveLength(0);
  });

  it('a boat lookup error fails closed (no writes)', async () => {
    harness = await loadCreatePaymentIntent({
      db: (call) => (call.table === 'boats' && call.op === 'select' ? { data: null, error: { message: 'boom' } } : undefined),
    });
    const res = await harness.handle(form());
    expect(res.status).toBe(400);
    expect(harness.db.calls.filter((c) => c.op !== 'select' && c.op !== 'rpc')).toHaveLength(0);
    expect(harness.stripe.calls).toHaveLength(0);
  });
});

describe('public intake: committed orders and the shared customers row', () => {
  const custRow = (over: Record<string, unknown> = {}) => ({
    id: 'cust-1', email: 'pat@example.com', name: 'Pat Real', phone: '', birthday: null, stripe_customer_id: null, ...over,
  });

  it('a pending boat whose order has a saved card is established: held, no writes', async () => {
    const lead = boatRow({ client_status: 'pending' });
    const h = await load({ boatsByEmail: [lead], boatOrders: [{ boat_id: EST_ID, status: 'pending', stripe_payment_method_id: 'pm_1' }] });
    const res = await h.handle(form());
    expect(res.body).toMatchObject({ intentType: 'none', requiresReview: true });
    expect(nonSelect(h, 'boats')).toHaveLength(0);
    expect(h.stripe.calls).toHaveLength(0);
    expect(h.db.writes('service_orders', 'insert')[0].payload.metadata.intake_hold).toBe('established_boat');
  });

  it('a pending boat with a confirmed or completed order is established too', async () => {
    for (const status of ['confirmed', 'completed', 'in_progress']) {
      const h = await load({ idBoat: boatRow({ id: LEAD_ID, client_status: 'pending' }), boatOrders: [{ boat_id: LEAD_ID, status }] });
      await h.handle(form({ leadBoatId: LEAD_ID }));
      expect(nonSelect(h, 'boats')).toHaveLength(0);
      h.cleanup(); harness = null;
    }
  });

  it('customer established only with ANOTHER provider: held, customers row and Stripe untouched', async () => {
    const elsewhere = boatRow({ id: 'x', provider_id: '99999999-9999-4999-8999-999999999999', client_status: 'active_sub' });
    const h = await load({ customer: custRow({ stripe_customer_id: 'cus_other' }), anyBoatsByEmail: [elsewhere] });
    const res = await h.handle(form());
    expect(res.body).toMatchObject({ intentType: 'none', requiresReview: true });
    expect(h.db.writes('customers')).toHaveLength(0);
    expect(h.db.writes('addresses')).toHaveLength(0);
    expect(h.stripe.calls).toHaveLength(0);
    expect(h.db.writes('service_orders', 'insert')[0].payload.metadata.intake_hold).toBe('established_customer');
  });

  it('customer with a completed order and no boats: held', async () => {
    const h = await load({ customer: custRow(), customerOrders: [{ id: 'o1', status: 'completed' }] });
    const res = await h.handle(form());
    expect(res.body.intentType).toBe('none');
    expect(h.db.writes('customers')).toHaveLength(0);
  });

  it('existing stripe_customer_id this flow did not create (no orders): held, no SetupIntent', async () => {
    const h = await load({ customer: custRow({ stripe_customer_id: 'cus_pro' }) });
    const res = await h.handle(form());
    expect(res.body.intentType).toBe('none');
    expect(h.stripe.calls).toHaveLength(0);
    expect(h.db.writes('service_orders', 'insert')[0].payload.metadata.intake_hold).toBe('existing_stripe_customer');
  });

  it('existing stripe_customer_id with another live order not from this checkout: held', async () => {
    const h = await load({
      customer: custRow({ stripe_customer_id: 'cus_prev' }),
      customerOrders: [
        { id: 'o1', status: 'pending', stripe_customer_id: 'cus_prev' },
        { id: 'o2', status: 'pending_review', stripe_customer_id: null },
      ],
    });
    const res = await h.handle(form());
    expect(res.body.intentType).toBe('none');
    expect(h.stripe.calls).toHaveLength(0);
  });

  it('retry after a failed card step: same Stripe customer reused, blanks filled, stored values kept', async () => {
    const h = await load({
      customer: custRow({ stripe_customer_id: 'cus_prev', phone: '' }),
      customerOrders: [{ id: 'o1', status: 'pending', stripe_customer_id: 'cus_prev', stripe_payment_method_id: null }],
      address: { id: 'addr-1', street: '9 Old Rd', city: 'Berkeley', state: 'CA', zip: null },
    });
    const res = await h.handle(form());
    expect(res.status).toBe(200);
    expect(res.body.intentType).toBe('setup');
    expect(h.stripe.named('customers.retrieve')).toEqual([['customers.retrieve', 'cus_prev']]);
    expect(h.db.writes('customers', 'upsert')).toHaveLength(0);
    const [custUpd] = h.db.writes('customers', 'update');
    expect(custUpd.payload).toEqual({ phone: '5105550100' }); // name 'Pat Real' kept
    const [addrUpd] = h.db.writes('addresses', 'update');
    expect(addrUpd.payload).toEqual({ zip: '94710' }); // street '9 Old Rd' kept
    const [order] = h.db.writes('service_orders', 'insert');
    expect(order.payload.metadata.proposed_customer).toMatchObject({ name: 'Pat Example', billing_address: { street: '1 Main St' } });
    expect(order.payload.metadata).not.toHaveProperty('intake_hold');
  });

  it('existing customer with no Stripe id and no history: lead path, nothing non-empty overwritten', async () => {
    const h = await load({ customer: custRow({ name: 'Pat Example', phone: '5105550100' }) });
    const res = await h.handle(form());
    expect(res.body.intentType).toBe('setup');
    expect(h.db.writes('customers', 'upsert')).toHaveLength(0);
    expect(h.db.writes('customers', 'update').filter((c) => !('stripe_customer_id' in c.payload))).toHaveLength(0);
    const [order] = h.db.writes('service_orders', 'insert');
    expect(order.payload.metadata ?? {}).not.toHaveProperty('proposed_customer');
  });
});
