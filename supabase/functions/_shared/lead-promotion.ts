// Lead -> customer promotion after a successful card checkout.
//
// create-payment-intent inserts a new site boat as a LEAD (client_status
// 'pending'), the same as Pro's intake. Once the customer has saved a card for a
// non-review order (setup_intent.succeeded, diving-stripe-webhook), that boat is
// a customer's boat and must stop being a writable lead, or the next anonymous
// submission with the same email could overwrite it.
//
// Same transition Pro's scheduleOrder makes (lib/order-schedule-writes.ts
// promoteClientStatus): from a lead to 'active_sub' (recurring) or
// 'active_onetime' (one-time), and only from a lead, never downgrading an
// established status. A lead archived as lost (cancelled + lead_lost_at) also
// clears the lost stamp and comes back active, as Pro's reopenArchivedLead does.
// The update is a compare-and-set on the status read, so a webhook replay or a
// concurrent operator change writes nothing.
//
// Review orders (marina review, pay by invoice, a held existing-customer order)
// are NOT promoted here: the operator promotes them in Pro when scheduling.
//
// Pure decision + a tiny orchestrator with injected I/O, so it is unit-testable.

import { isWritableLead } from './boat-match.ts'

export interface PromotionOrder {
  id: string
  boat_id: string | null
  provider_id: string | null
  service_interval: string | null
  requires_review: boolean | null
  status?: string | null
}

export interface PromotionBoat {
  id: string
  provider_id: string | null
  client_status: string | null
  lead_lost_at?: string | null
}

export type PromotionPlan =
  | { promote: false; reason: 'no_boat' | 'review' | 'cancelled_order' | 'provider_mismatch' | 'not_a_lead' }
  | { promote: true; fromStatus: string; patch: Record<string, unknown> }

export function isRecurringInterval(interval: string | null | undefined): boolean {
  const v = (interval ?? '').trim()
  return v !== '' && v !== 'one-time' && v !== 'one_time'
}

export function planLeadPromotion(
  order: PromotionOrder,
  boat: PromotionBoat | null,
  nowIso: string,
): PromotionPlan {
  if (!order.boat_id || !boat) return { promote: false, reason: 'no_boat' }
  if (order.requires_review) return { promote: false, reason: 'review' }
  if (order.status === 'cancelled') return { promote: false, reason: 'cancelled_order' }
  if (!order.provider_id || boat.provider_id !== order.provider_id) {
    return { promote: false, reason: 'provider_mismatch' }
  }
  if (!boat.client_status || !isWritableLead(boat)) return { promote: false, reason: 'not_a_lead' }
  const patch: Record<string, unknown> = {
    client_status: isRecurringInterval(order.service_interval) ? 'active_sub' : 'active_onetime',
    is_active: true,
    updated_at: nowIso,
  }
  if (boat.lead_lost_at) {
    patch.lead_lost_at = null
    patch.lead_lost_reason = null
  }
  return { promote: true, fromStatus: boat.client_status, patch }
}

export interface PromotionDeps {
  loadOrder(orderId: string): Promise<PromotionOrder | null>
  loadBoat(boatId: string, providerId: string): Promise<PromotionBoat | null>
  /** Compare-and-set: update only while the boat is still in this provider and
   *  still has `fromStatus`. Returns whether a row was written. */
  updateBoat(boatId: string, providerId: string, fromStatus: string, patch: Record<string, unknown>): Promise<boolean>
  now(): string
}

export type PromotionResult =
  | { status: 'promoted'; boatId: string; clientStatus: string }
  | { status: 'skipped'; reason: string }

export async function promoteLeadBoatForOrder(orderId: string, deps: PromotionDeps): Promise<PromotionResult> {
  const order = await deps.loadOrder(orderId)
  if (!order) return { status: 'skipped', reason: 'no_order' }
  const boat = order.boat_id && order.provider_id ? await deps.loadBoat(order.boat_id, order.provider_id) : null
  const plan = planLeadPromotion(order, boat, deps.now())
  if (!plan.promote) return { status: 'skipped', reason: plan.reason }
  const written = await deps.updateBoat(order.boat_id as string, order.provider_id as string, plan.fromStatus, plan.patch)
  return written
    ? { status: 'promoted', boatId: order.boat_id as string, clientStatus: String(plan.patch.client_status) }
    : { status: 'skipped', reason: 'status_changed' }
}
