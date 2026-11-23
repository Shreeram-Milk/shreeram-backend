import { createHmac } from 'node:crypto'
import { AppError } from '../../http/errors.js'
import type { RefundGateway } from '../../integrations/payments/gateway.js'
import { safeEqual } from '../auth/crypto.js'
import type { Notifier } from '../notifications/notifier.js'
import { formatRupees } from '../notifications/rules.js'
import type { RefundRepository } from './repository.js'
import { fingerprint, type RefundAttempt, type RefundBatch, type RefundSource } from './types.js'

type Actor = { adminId: string; sessionHash: string; ip: string | null }
type Dependencies = {
  repository: RefundRepository; gateway: RefundGateway | null; secret: string; notifier: Notifier
  now?: () => number; logger?: { error(data: object, message: string): void }
}
const unavailable = () => new AppError(503, 'REFUNDS_NOT_CONFIGURED', 'PhonePe refunds are not configured on this server.')
const expired = () => new AppError(409, 'REFUND_REVIEW_EXPIRED', 'This review expired or changed. Close the window and review the refund again.')

export function createRefundService({ repository, gateway, secret, notifier, now = Date.now, logger = { error() {} } }: Dependencies) {
  const sign = (value: string) => createHmac('sha256', secret).update(`refund-review:${value}`).digest('base64url')

  async function notify(batch: RefundBatch) {
    if (batch.status !== 'completed') return
    await notifier.notify({ event: 'refund_sent', customerId: batch.customerId, vars: { amount: formatRupees(batch.amountPaise), order: '' },
      link: batch.source.kind === 'wallet' ? '/wallet' : null, dedupeKey: `phonepe-refund:${batch.id}` })
  }

  async function process(attempt: RefundAttempt): Promise<boolean> {
    if (!gateway) throw unavailable()
    try {
      if (attempt.status === 'completed' || attempt.status === 'failed') return true
      let batch: RefundBatch
      if (attempt.status === 'created') {
        if (!(await repository.claim(attempt.id))) return true
        const result = await gateway.createRefund({ merchantRefundId: attempt.merchantRefundId, originalMerchantOrderId: attempt.merchantOrderId, amountPaise: attempt.amountPaise })
        // The initiation response can only acknowledge submission. A status query must confirm terminal outcomes.
        batch = await repository.save(attempt.id, result.state === 'PENDING' ? result : await gateway.fetchRefundStatus(attempt.merchantRefundId))
      } else {
        batch = await repository.save(attempt.id, await gateway.fetchRefundStatus(attempt.merchantRefundId))
      }
      await notify(batch)
      return true
    } catch (error) {
      // A timeout may have happened AFTER money was sent. Only query this same ID from now on; never submit it again.
      await repository.defer(attempt.id)
      logger.error({ attemptId: attempt.id, err: error }, 'Refund still needs confirmation')
      return false
    }
  }

  return {
    async review(source: RefundSource, actor: Actor) {
      if (!gateway) throw unavailable()
      const plan = await repository.preview(source)
      const expiresAt = now() + 5 * 60_000
      const value = Buffer.from(JSON.stringify({ source, adminId: actor.adminId, sessionHash: actor.sessionHash, fingerprint: fingerprint(plan), expiresAt })).toString('base64url')
      return { plan, reviewToken: plan.parts.length ? `${value}.${sign(value)}` : null, expiresAt: new Date(expiresAt).toISOString() }
    },

    async confirm(source: RefundSource, token: string, actor: Actor): Promise<RefundBatch> {
      if (!gateway) throw unavailable()
      const [value, signature, extra] = token.split('.')
      if (!value || !signature || extra || !safeEqual(signature, sign(value))) throw expired()
      let claim: Record<string, unknown>
      try { claim = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Record<string, unknown> } catch { throw expired() }
      const expectedSource = claim.source as Partial<RefundSource> | undefined
      if (claim.adminId !== actor.adminId || claim.sessionHash !== actor.sessionHash || expectedSource?.kind !== source.kind || expectedSource.id !== source.id ||
        typeof claim.expiresAt !== 'number' || claim.expiresAt <= now() || typeof claim.fingerprint !== 'string') throw expired()
      const batch = await repository.reserve(source, claim.fingerprint, actor)
      const next = batch.attempts.find(a => a.status === 'created')
      if (next) await process(next)
      const current = (await repository.batch(source)) ?? batch
      await notify(current)
      return current
    },

    async check(source: RefundSource): Promise<RefundBatch> {
      if (!gateway) throw unavailable()
      const batch = await repository.batch(source)
      if (!batch) throw new AppError(404, 'REFUND_NOT_FOUND', 'No refund has been submitted for this request.')
      const next = batch.attempts.find(a => a.status === 'unknown' || a.status === 'pending' || a.status === 'created')
      if (next) await process(next)
      const current = (await repository.batch(source)) ?? batch
      await notify(current)
      return current
    },

    async webhook(authorization: string | undefined, body: { event?: string; payload?: Record<string, unknown> }) {
      if (!gateway?.verifyWebhook(authorization)) throw new AppError(401, 'WEBHOOK_UNAUTHORISED', 'Not authorised.')
      const id = body.payload?.merchantRefundId ?? body.payload?.refundId
      if (typeof id !== 'string' || !id || id.length > 100) return
      const attempt = await repository.byMerchantId(id)
      if (!attempt) return
      // Authenticated body is a hint only. The provider status API is the authority.
      const batch = await repository.save(attempt.id, await gateway.fetchRefundStatus(attempt.merchantRefundId))
      await notify(batch)
    },

    async reconcile(): Promise<{ checked: number; failures: number }> {
      if (!gateway) return { checked: 0, failures: 0 }
      const attempts = await repository.unfinished()
      // Bound each pass; old unknown refunds are rotated by checked_at so one cannot starve the rest.
      let failures = 0
      for (const attempt of attempts.slice(0, 5)) if (!(await process(attempt))) failures++
      return { checked: Math.min(attempts.length, 5), failures }
    },
  }
}
export type RefundService = ReturnType<typeof createRefundService>
