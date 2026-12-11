import { describe, expect, it } from 'vitest';
import {
  isRecurringInterval,
  planLeadPromotion,
  promoteLeadBoatForOrder,
  type PromotionBoat,
  type PromotionOrder,
} from '../supabase/functions/_shared/lead-promotion.ts';
import fs from 'node:fs';

const P = '11111111-1111-4111-8111-111111111111';
const NOW = '2026-12-11T00:00:00.000Z';
const order = (o: Partial<PromotionOrder> = {}): PromotionOrder => ({
  id: 'order-1', boat_id: 'boat-1', provider_id: P, service_interval: 'bimonthly', requires_review: false, status: 'pending', ...o,
});
const boat = (b: Partial<PromotionBoat> = {}): PromotionBoat => ({
  id: 'boat-1', provider_id: P, client_status: 'pending', lead_lost_at: null, ...b,
});

describe('planLeadPromotion', () => {
  it('recurring order: pending lead -> active_sub', () => {
    expect(planLeadPromotion(order(), boat(), NOW)).toEqual({
      promote: true, fromStatus: 'pending',
      patch: { client_status: 'active_sub', is_active: true, updated_at: NOW },
    });
  });

  it('one-time order (either spelling): -> active_onetime', () => {
    for (const iv of ['one-time', 'one_time']) {
      const plan = planLeadPromotion(order({ service_interval: iv }), boat(), NOW);
      expect(plan.promote && plan.patch.client_status).toBe('active_onetime');
    }
    expect(isRecurringInterval('monthly')).toBe(true);
    expect(isRecurringInterval(null)).toBe(false);
  });

  it('a lost lead comes back active and its lost stamp is cleared', () => {
    const plan = planLeadPromotion(order(), boat({ client_status: 'cancelled', lead_lost_at: '2026-11-01' }), NOW);
    expect(plan).toMatchObject({ promote: true, fromStatus: 'cancelled', patch: { client_status: 'active_sub', lead_lost_at: null, lead_lost_reason: null } });
  });

  it.each(['active_sub', 'active_onetime', 'paused', null])('never touches an established status (%s)', (status) => {
    expect(planLeadPromotion(order(), boat({ client_status: status }), NOW)).toEqual({ promote: false, reason: 'not_a_lead' });
  });

  it('never touches a cancelled plan (no lead_lost_at)', () => {
    expect(planLeadPromotion(order(), boat({ client_status: 'cancelled' }), NOW).promote).toBe(false);
  });

  it('skips review orders, cancelled orders, missing boats and another provider', () => {
    expect(planLeadPromotion(order({ requires_review: true }), boat(), NOW)).toEqual({ promote: false, reason: 'review' });
    expect(planLeadPromotion(order({ status: 'cancelled' }), boat(), NOW)).toEqual({ promote: false, reason: 'cancelled_order' });
    expect(planLeadPromotion(order({ boat_id: null }), null, NOW)).toEqual({ promote: false, reason: 'no_boat' });
    expect(planLeadPromotion(order(), boat({ provider_id: 'other' }), NOW)).toEqual({ promote: false, reason: 'provider_mismatch' });
  });
});

describe('promoteLeadBoatForOrder', () => {
  function deps(state: { status: string | null; lost?: string | null }, o = order()) {
    const updates: Array<[string, string, string, Record<string, unknown>]> = [];
    return {
      updates,
      deps: {
        loadOrder: async () => o,
        loadBoat: async (id: string, providerId: string) =>
          providerId === P ? boat({ id, client_status: state.status, lead_lost_at: state.lost ?? null }) : null,
        updateBoat: async (id: string, providerId: string, from: string, patch: Record<string, unknown>) => {
          updates.push([id, providerId, from, patch]);
          if (state.status !== from) return false; // compare-and-set
          state.status = String(patch.client_status);
          return true;
        },
        now: () => NOW,
      },
    };
  }

  it('promotes once; a webhook replay writes nothing', async () => {
    const state = { status: 'pending' as string | null };
    const d = deps(state);
    expect(await promoteLeadBoatForOrder('order-1', d.deps)).toEqual({ status: 'promoted', boatId: 'boat-1', clientStatus: 'active_sub' });
    expect(await promoteLeadBoatForOrder('order-1', d.deps)).toEqual({ status: 'skipped', reason: 'not_a_lead' });
    expect(d.updates).toHaveLength(1);
    expect(d.updates[0].slice(0, 3)).toEqual(['boat-1', P, 'pending']);
  });

  it('a concurrent status change wins (compare-and-set)', async () => {
    const state = { status: 'pending' as string | null };
    const d = deps(state);
    d.deps.updateBoat = async () => false;
    expect(await promoteLeadBoatForOrder('order-1', d.deps)).toEqual({ status: 'skipped', reason: 'status_changed' });
  });

  it('no order: skipped', async () => {
    const d = deps({ status: 'pending' });
    d.deps.loadOrder = async () => null;
    expect(await promoteLeadBoatForOrder('x', d.deps)).toEqual({ status: 'skipped', reason: 'no_order' });
  });
});

describe('diving-stripe-webhook wiring', () => {
  const src = fs.readFileSync(new URL('../supabase/functions/diving-stripe-webhook/index.ts', import.meta.url), 'utf8');
  it('promotes inside handleSetupIntentSucceeded, provider-scoped compare-and-set, non-fatal', () => {
    const handler = src.slice(src.indexOf('async function handleSetupIntentSucceeded'), src.indexOf('async function claimOperatorSms'));
    expect(handler).toContain('await promoteLeadBoatForOrder(authRow.service_order_id, leadPromotionDeps())');
    expect(handler).toContain('[webhook-write-failed] table=boats');
    const depsFn = src.slice(src.indexOf('function leadPromotionDeps()'));
    expect(depsFn).toContain(".eq('id', boatId).eq('provider_id', providerId).eq('client_status', fromStatus)");
    expect(depsFn).toContain(".eq('id', boatId).eq('provider_id', providerId).maybeSingle()");
  });
});
