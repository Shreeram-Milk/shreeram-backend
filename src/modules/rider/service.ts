import { AppError } from '../../http/errors.js'
import { newToken, sha256 } from '../auth/crypto.js'
import type { AuthService, RequestContext, SignedInAdmin } from '../auth/service.js'
import { addDays, indiaClock } from '../delivery-brain/rules.js'
import type { Notifier } from '../notifications/notifier.js'
import type { OrderService } from '../orders/service.js'
import type { ProductionPlanService } from '../production-planning/service.js'
import type { RiderRepository } from './repository.js'
import type { RiderCheckInBody, RiderDeliveriesBody } from './schema.js'

/** The rider app keeps the owner signed in on one phone for a month; signing out from the app ends it at once. */
export const RIDER_SESSION_DAYS = 30
const days = (count: number) => count * 24 * 60 * 60_000
/** How far back and ahead the rider app may look. Past days show how they ended; coming days show what is booked so far. */
export const RIDER_PAST_DAYS = 31
export const RIDER_AHEAD_DAYS = 7

type Dependencies = {
  repository: RiderRepository
  /** Password + emailed code, the same as the admin panel. */
  auth: Pick<AuthService, 'startLogin' | 'confirmCode'>
  plans: Pick<ProductionPlanService, 'riderSheetFor'>
  orders: Pick<OrderService, 'adminBulkStatus'>
  notifier: Notifier
  now?: () => Date
}
type Actor = { adminId: string; ip: string | null }

/**
 * The rider's day: which windows have deliveries, the sheet of houses for a window, "I have reached this PIN code" (which tells the
 * customers there that the rider is about 15-20 minutes away) and closing deliveries as delivered or missed. The rules for the sheet
 * and for order status are the same ones the admin panel uses; nothing is copied here.
 */
export function createRiderService({ repository, auth, plans, orders, notifier, now = () => new Date() }: Dependencies) {
  const today = () => indiaClock(now()).date
  /** The day asked for, or today. A day outside the allowed range is refused rather than silently replaced. */
  const dayOf = (asked: string | undefined) => {
    const current = today()
    if (!asked) return current
    if (asked < addDays(current, -RIDER_PAST_DAYS) || asked > addDays(current, RIDER_AHEAD_DAYS)) throw new AppError(400, 'DATE_OUT_OF_RANGE', `Choose a day from ${RIDER_PAST_DAYS} days ago to ${RIDER_AHEAD_DAYS} days ahead.`)
    return asked
  }

  return {
    startLogin: (email: string, password: string, context: RequestContext) => auth.startLogin(email, password, context),

    async completeLogin(email: string, code: string, context: RequestContext): Promise<{ token: string; expiresAt: Date; rider: SignedInAdmin }> {
      const rider = await auth.confirmCode(email, code, context)
      const token = newToken()
      const expiresAt = new Date(now().getTime() + days(RIDER_SESSION_DAYS))
      await repository.createSession({ adminId: rider.id, tokenHash: sha256(token), expiresAt, userAgent: context.userAgent?.slice(0, 300) ?? null, ip: context.ip })
      return { token, expiresAt, rider }
    },

    /** Who is signed in for this token, or null when it is missing, expired, signed out, or the person was disabled. */
    async authenticate(token: string | undefined): Promise<SignedInAdmin | null> {
      if (!token) return null
      const session = await repository.findSession(sha256(token), now())
      if (!session) return null
      await repository.touchSession(session.sessionId, now())
      return { id: session.adminId, email: session.email }
    },

    async logout(token: string | undefined): Promise<void> {
      if (token) await repository.revokeSession(sha256(token), now())
    },

    /** One day's windows with their counts (today unless another day is asked for). `today` lets the app know whether the day can still be worked on. */
    async day(asked?: string) {
      const date = dayOf(asked)
      return { date, today: today(), windows: await repository.windows(date) }
    },

    /**
     * The houses still to visit in one window, the houses already finished (delivered or missed, kept so the rider can see how each
     * one ended), and which PIN codes are already checked in.
     */
    async sheet(slotId: string, asked?: string) {
      const date = dayOf(asked)
      const [sheet, checkIns, done] = await Promise.all([plans.riderSheetFor(date, slotId), repository.checkIns(date, slotId), repository.closedStops(date, slotId)])
      return { sheet, checkIns, done }
    },

    /**
     * "I have reached this PIN code." Every customer with an open order there (in this window, today) gets one "arriving in about 15-20
     * minutes" message. Pressing it again, or from a second phone, tells nobody twice.
     */
    async checkIn(input: RiderCheckInBody, actor: Actor): Promise<{ alreadyCheckedIn: boolean; customersNotified: number }> {
      const date = today()
      const sheet = await plans.riderSheetFor(date, input.slotId)
      if (!sheet.areas.some(area => area.pinCode === input.pinCode)) {
        throw new AppError(409, 'NO_OPEN_ORDERS_IN_PIN', 'There are no deliveries left in this PIN code for this window.')
      }
      const checkInId = await repository.recordCheckIn({ adminId: actor.adminId, date, slotId: input.slotId, pinCode: input.pinCode })
      if (!checkInId) {
        const earlier = (await repository.checkIns(date, input.slotId)).find(entry => entry.pinCode === input.pinCode)
        return { alreadyCheckedIn: true, customersNotified: earlier?.customersNotified ?? 0 }
      }
      const waiting = await repository.waitingCustomers(date, input.slotId, input.pinCode)
      // The notifier never throws and never makes us wait for the phone. The dedupe key makes each customer's message a once-only event.
      await Promise.all(waiting.map(customer => notifier.notify({
        event: 'rider_arriving', customerId: customer.customerId, vars: { order: customer.orderNumber, window: sheet.slot.name },
        link: `/order-tracking?orderId=${customer.orderId}`, dedupeKey: `rider-arriving:${date}:${input.slotId}:${input.pinCode}:${customer.customerId}`,
      })))
      await repository.setNotified(checkInId, waiting.length)
      return { alreadyCheckedIn: false, customersNotified: waiting.length }
    },

    /** Closes one house's orders (a house can have several) as delivered or missed, with the same rules and customer messages as the admin panel. */
    markOrders: (input: RiderDeliveriesBody, actor: Actor) => orders.adminBulkStatus({ orderIds: input.orderIds, status: input.status, note: 'Rider app' }, actor, { handedOver: true }),
  }
}

export type RiderService = ReturnType<typeof createRiderService>
