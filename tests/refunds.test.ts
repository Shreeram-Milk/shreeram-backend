import { describe, expect, it, vi } from 'vitest'
import { createRefundService } from '../src/modules/refunds/service.js'
import { fingerprint, type RefundAttempt, type RefundBatch, type RefundPlan } from '../src/modules/refunds/types.js'
import type { RefundRepository } from '../src/modules/refunds/repository.js'
import { noopNotifier } from '../src/modules/notifications/notifier.js'
import { PaymentGatewayError, type GatewayRefund, type RefundGateway } from '../src/integrations/payments/gateway.js'
import { AppError } from '../src/http/errors.js'

const source = { kind: 'adjustment' as const, id: '7f8a0949-7375-4c59-b35d-bdc7aaa871f3' }
const actor = { adminId: 'owner', sessionHash: 'signed-in-session', ip: '127.0.0.1' }
const part = { paymentId: 'payment-1', merchantOrderId: 'SRMoriginal', amountPaise: 5000 }
const answer = (state: GatewayRefund['state'] = 'PENDING'): GatewayRefund => ({ state, amountPaise: 5000, providerRefundId: 'OMR1', errorCode: '' })

function setup() {
  let now = 1000
  let batch: RefundBatch | null = null
  const plan: RefundPlan = { source, customerId: 'customer', customerName: 'Customer', customerContact: 'customer@example.com', amountPaise: 5000, reason: 'Cancelled order', parts: [part], batch: null }
  const repository: RefundRepository = {
    preview: vi.fn(async () => structuredClone(batch ? { ...plan, batch, parts: [] } : plan)),
    reserve: vi.fn(async (_source, expected) => {
      if (batch) return structuredClone(batch)
      if (expected !== fingerprint(plan)) throw new AppError(409, 'REFUND_REVIEW_CHANGED', 'Changed')
      batch = { id: 'batch-1', source, customerId: 'customer', amountPaise: 5000, status: 'processing',
        attempts: [{ ...part, id: 'attempt-1', batchId: 'batch-1', merchantRefundId: 'SRMRunique1', status: 'created', providerReference: '', errorCode: '' }] }
      return structuredClone(batch)
    }),
    claim: vi.fn(async id => {
      const attempt = batch?.attempts.find(a => a.id === id)
      if (!attempt || attempt.status !== 'created') return false
      attempt.status = 'unknown'
      return true
    }),
    save: vi.fn(async (_id, result) => {
      const attempt = batch?.attempts[0]
      if (!batch || !attempt) throw new Error('Missing attempt')
      if (result.amountPaise !== attempt.amountPaise) throw new Error('Wrong amount')
      if (attempt.status !== 'completed' && attempt.status !== 'failed') {
        attempt.status = result.state === 'COMPLETED' ? 'completed' : result.state === 'FAILED' ? 'failed' : 'pending'
        attempt.providerReference = result.providerRefundId
        batch.status = attempt.status === 'completed' ? 'completed' : attempt.status === 'failed' ? 'failed' : 'processing'
      }
      return structuredClone(batch)
    }),
    batch: vi.fn(async () => structuredClone(batch)),
    byMerchantId: vi.fn(async id => batch?.attempts.find(a => a.merchantRefundId === id || a.providerReference === id) ?? null),
    unfinished: vi.fn(async () => structuredClone(batch?.attempts.filter(a => ['created', 'unknown', 'pending'].includes(a.status)) ?? [])),
    defer: vi.fn(async () => {}),
  }
  const gateway: RefundGateway = { createRefund: vi.fn(async () => answer()), fetchRefundStatus: vi.fn(async () => answer('COMPLETED')), verifyWebhook: vi.fn(auth => auth === 'genuine') }
  const notifications = new Map<string, unknown>()
  const notifier = { ...noopNotifier, notify: vi.fn(async (input: Parameters<typeof noopNotifier.notify>[0]) => { notifications.set(input.dedupeKey ?? '', input) }) }
  const service = createRefundService({ repository, gateway, secret: 'server-secret', notifier, now: () => now })
  return { service, repository, gateway, plan, notifications, setNow: (value: number) => { now = value } }
}

describe('admin refunds', () => {
  it('review never reserves money or contacts PhonePe', async () => {
    const f = setup()
    const review = await f.service.review(source, actor)
    expect(review.plan.parts).toEqual([part])
    expect(review.reviewToken).toBeTruthy()
    expect(f.repository.reserve).not.toHaveBeenCalled()
    expect(f.gateway.createRefund).not.toHaveBeenCalled()
  })

  it('rejects edited, expired, other-admin, other-session and other-refund approvals before reserving', async () => {
    const f = setup()
    const { reviewToken } = await f.service.review(source, actor)
    await expect(f.service.confirm(source, `${reviewToken}x`, actor)).rejects.toMatchObject({ code: 'REFUND_REVIEW_EXPIRED' })
    await expect(f.service.confirm(source, reviewToken!, { ...actor, adminId: 'someone-else' })).rejects.toMatchObject({ code: 'REFUND_REVIEW_EXPIRED' })
    await expect(f.service.confirm(source, reviewToken!, { ...actor, sessionHash: 'other-session' })).rejects.toMatchObject({ code: 'REFUND_REVIEW_EXPIRED' })
    await expect(f.service.confirm({ ...source, kind: 'wallet' }, reviewToken!, actor)).rejects.toMatchObject({ code: 'REFUND_REVIEW_EXPIRED' })
    f.setNow(301_001)
    await expect(f.service.confirm(source, reviewToken!, actor)).rejects.toMatchObject({ code: 'REFUND_REVIEW_EXPIRED' })
    expect(f.repository.reserve).not.toHaveBeenCalled()
  })

  it('checks that the allocation has not changed since review', async () => {
    const f = setup()
    const review = await f.service.review(source, actor)
    f.plan.amountPaise = 6000
    await expect(f.service.confirm(source, review.reviewToken!, actor)).rejects.toMatchObject({ code: 'REFUND_REVIEW_CHANGED' })
    expect(f.gateway.createRefund).not.toHaveBeenCalled()
  })

  it('a double click and a concurrent retry submit only one merchant refund ID', async () => {
    const f = setup()
    const { reviewToken } = await f.service.review(source, actor)
    const results = await Promise.all([f.service.confirm(source, reviewToken!, actor), f.service.confirm(source, reviewToken!, actor)])
    expect(results.map(r => r.id)).toEqual(['batch-1', 'batch-1'])
    expect(f.gateway.createRefund).toHaveBeenCalledTimes(1)
    expect(f.gateway.createRefund).toHaveBeenCalledWith({ merchantRefundId: 'SRMRunique1', originalMerchantOrderId: 'SRMoriginal', amountPaise: 5000 })
  })

  it('an initiation acknowledgement stays pending; completion comes from the status API', async () => {
    const f = setup()
    const { reviewToken } = await f.service.review(source, actor)
    expect((await f.service.confirm(source, reviewToken!, actor)).status).toBe('processing')
    expect(f.notifications.size).toBe(0)
    expect((await f.service.check(source)).status).toBe('completed')
    expect(f.notifications.size).toBe(1)
  })

  it('a timeout after submission stays unknown and is never submitted again, even after restarting the service', async () => {
    const f = setup()
    vi.mocked(f.gateway.createRefund).mockRejectedValueOnce(new Error('Timeout after PhonePe accepted it'))
    const { reviewToken } = await f.service.review(source, actor)
    const first = await f.service.confirm(source, reviewToken!, actor)
    expect(first.attempts[0]?.status).toBe('unknown')
    const restarted = createRefundService({ repository: f.repository, gateway: f.gateway, secret: 'server-secret', notifier: noopNotifier })
    await restarted.reconcile()
    expect(f.gateway.createRefund).toHaveBeenCalledTimes(1)
    expect(f.gateway.fetchRefundStatus).toHaveBeenCalledWith('SRMRunique1')
    expect((await f.repository.batch(source))?.status).toBe('completed')
  })

  it('does not resubmit or announce completion when PhonePe keeps rejecting refund authorization', async () => {
    const f = setup()
    vi.mocked(f.gateway.createRefund).mockRejectedValue(new PaymentGatewayError('PhonePe refund submission failed (HTTP 401, AUTHORIZATION_FAILED).', 401))
    vi.mocked(f.gateway.fetchRefundStatus).mockRejectedValue(new PaymentGatewayError('PhonePe refund status check failed (HTTP 401, AUTHORIZATION_FAILED).', 401))
    const { reviewToken } = await f.service.review(source, actor)
    const first = await f.service.confirm(source, reviewToken!, actor)
    expect(first.attempts[0]?.status).toBe('unknown')
    await f.service.check(source)
    const restarted = createRefundService({ repository: f.repository, gateway: f.gateway, secret: 'server-secret', notifier: noopNotifier })
    await restarted.reconcile()
    const unresolved = await f.repository.batch(source)
    expect(unresolved?.status).toBe('processing')
    expect(unresolved?.attempts[0]?.status).toBe('unknown')
    expect(f.gateway.createRefund).toHaveBeenCalledTimes(1)
    expect(f.gateway.fetchRefundStatus).toHaveBeenCalledTimes(2)
    expect(f.repository.save).not.toHaveBeenCalled()
    expect(f.repository.defer).toHaveBeenCalledTimes(3)
    expect(f.notifications.size).toBe(0)
  })

  it('a forged webhook cannot query or update any refund; an authenticated body is still verified with PhonePe', async () => {
    const f = setup()
    const { reviewToken } = await f.service.review(source, actor)
    await f.service.confirm(source, reviewToken!, actor)
    const body = { event: 'pg.refund.completed', payload: { merchantRefundId: 'SRMRunique1', state: 'COMPLETED', amount: 1 } }
    await expect(f.service.webhook('forged', body)).rejects.toMatchObject({ status: 401 })
    expect(f.gateway.fetchRefundStatus).not.toHaveBeenCalled()
    vi.mocked(f.gateway.fetchRefundStatus).mockResolvedValueOnce(answer('PENDING'))
    await f.service.webhook('genuine', body)
    expect((await f.repository.batch(source))?.status).toBe('processing')
    await f.service.webhook('genuine', body)
    await f.service.webhook('genuine', body)
    expect((await f.repository.batch(source))?.status).toBe('completed')
    expect(f.notifications.size).toBe(1)
  })

  it('a failed refund is shown as failed, never completed or announced as sent', async () => {
    const f = setup()
    vi.mocked(f.gateway.fetchRefundStatus).mockResolvedValue(answer('FAILED'))
    const { reviewToken } = await f.service.review(source, actor)
    await f.service.confirm(source, reviewToken!, actor)
    expect((await f.service.check(source)).status).toBe('failed')
    expect(f.notifications.size).toBe(0)
  })

  it('a provider amount mismatch remains unresolved and cannot claim completion', async () => {
    const f = setup()
    vi.mocked(f.gateway.fetchRefundStatus).mockResolvedValue({ ...answer('COMPLETED'), amountPaise: 4999 })
    const { reviewToken } = await f.service.review(source, actor)
    await f.service.confirm(source, reviewToken!, actor)
    expect((await f.service.check(source)).status).toBe('processing')
    expect(f.notifications.size).toBe(0)
  })

  it('a resumed batch sends only parts already approved and never resends an unknown part', async () => {
    const f = setup()
    const { reviewToken } = await f.service.review(source, actor)
    await f.service.confirm(source, reviewToken!, actor)
    const attempts: RefundAttempt[] = [
      { ...part, id: 'a1', batchId: 'b1', merchantRefundId: 'm1', status: 'created', providerReference: '', errorCode: '' },
      { ...part, id: 'a2', batchId: 'b1', merchantRefundId: 'm2', status: 'unknown', providerReference: '', errorCode: '' },
    ]
    vi.mocked(f.repository.unfinished).mockResolvedValue(attempts)
    vi.mocked(f.repository.claim).mockResolvedValue(true)
    await f.service.reconcile()
    expect(f.gateway.createRefund).toHaveBeenLastCalledWith(expect.objectContaining({ merchantRefundId: 'm1' }))
    expect(f.gateway.fetchRefundStatus).toHaveBeenLastCalledWith('m2')
  })
})
