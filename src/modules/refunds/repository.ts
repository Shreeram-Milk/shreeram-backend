import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import type { Database } from '../../db/pool.js'
import { withTransaction } from '../../db/transaction.js'
import { AppError } from '../../http/errors.js'
import type { GatewayRefund } from '../../integrations/payments/gateway.js'
import { fingerprint, type RefundAttempt, type RefundBatch, type RefundPlan, type RefundSource } from './types.js'

type Row = Record<string, unknown>
type Query = Pick<PoolClient, 'query'>
export interface RefundRepository {
  preview(source: RefundSource): Promise<RefundPlan>
  reserve(source: RefundSource, expected: string, actor: { adminId: string; ip: string | null }): Promise<RefundBatch>
  claim(id: string): Promise<boolean>
  save(id: string, result: GatewayRefund): Promise<RefundBatch>
  batch(source: RefundSource): Promise<RefundBatch | null>
  byMerchantId(id: string): Promise<RefundAttempt | null>
  unfinished(): Promise<RefundAttempt[]>
  defer(id: string): Promise<void>
}
const attemptOf = (r: Row): RefundAttempt => ({
  id: String(r.id), batchId: String(r.batch_id), paymentId: String(r.payment_id), merchantOrderId: String(r.merchant_order_id),
  merchantRefundId: String(r.merchant_refund_id), amountPaise: Number(r.amount_paise), status: r.status as RefundAttempt['status'],
  providerReference: String(r.provider_reference), errorCode: String(r.error_code),
})
const ATTEMPTS = `select a.id, a.batch_id, a.payment_id, a.merchant_refund_id, a.amount_paise, a.status,
  a.provider_reference, a.error_code, p.provider_reference as merchant_order_id
  from refund_attempts a join payments p on p.id = a.payment_id`
const problem = (message: string) => new AppError(409, 'REFUND_UNAVAILABLE', message)

export function createRefundRepository(database: Database): RefundRepository {
  async function batchIn(q: Query, source: RefundSource): Promise<RefundBatch | null> {
    const { rows } = await q.query<Row>('select id, customer_id, amount_paise, status from refund_batches where source_kind = $1 and source_id = $2', [source.kind, source.id])
    const row = rows[0]
    if (!row) return null
    const { rows: attempts } = await q.query<Row>(`${ATTEMPTS} where a.batch_id = $1 order by a.created_at, a.id`, [row.id])
    return { id: String(row.id), source, customerId: String(row.customer_id), amountPaise: Number(row.amount_paise), status: row.status as RefundBatch['status'], attempts: attempts.map(attemptOf) }
  }

  async function planIn(q: Query, source: RefundSource, lock = false): Promise<RefundPlan> {
    const { rows } = source.kind === 'wallet'
      ? await q.query<Row>(`select r.customer_id, r.amount_paise, r.status, r.customer_note as reason, null::uuid as payment_id,
          c.name, coalesce(c.phone, c.email, '') as contact from wallet_refund_requests r join customers c on c.id = r.customer_id
          where r.id = $1 ${lock ? 'for update of r' : ''}`, [source.id])
      : await q.query<Row>(`select a.customer_id, a.amount_paise, a.status, a.reason, coalesce(a.payment_id, o.payment_id) as payment_id,
          c.name, coalesce(c.phone, c.email, '') as contact, a.adjustment_type
          from prepaid_adjustments a join customers c on c.id = a.customer_id left join orders o on o.id = a.order_id
          where a.id = $1 ${lock ? 'for update of a' : ''}`, [source.id])
    const row = rows[0]
    if (!row) throw new AppError(404, 'REFUND_NOT_FOUND', 'That refund request does not exist.')
    // One customer's reservations are serialized, including refunds against different payments.
    if (lock) await q.query('select id from customers where id = $1 for update', [row.customer_id])
    const batch = await batchIn(q, source)
    const base = { source, customerId: String(row.customer_id), customerName: String(row.name ?? ''), customerContact: String(row.contact ?? ''), reason: String(row.reason ?? ''), batch }
    if (batch && batch.status !== 'failed') return { ...base, amountPaise: batch.amountPaise, parts: [] }
    if (source.kind === 'adjustment' && row.adjustment_type !== 'refund_pending') throw problem('This item is not a refund.')
    if (row.status !== (source.kind === 'wallet' ? 'requested' : 'pending')) throw problem('This refund request was already handled.')
    const total = Number(row.amount_paise)
    const completed = batch?.attempts.filter(a => a.status === 'completed').reduce((sum, a) => sum + a.amountPaise, 0) ?? 0
    const amountPaise = total - completed
    if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) throw problem('This refund does not have a valid amount.')
    if (source.kind === 'adjustment' && !row.payment_id) throw problem('This item is not linked to an original PhonePe payment. Ask your developer to link the correct payment before refunding.')
    if (source.kind === 'wallet') {
      const { rows: old } = await q.query<Row>(`select r.id from wallet_refund_requests r where r.customer_id = $1 and r.status = 'sent'
        and not exists (select 1 from refunds f where f.wallet_refund_request_id = r.id) limit 1`, [row.customer_id])
      if (old[0]) throw problem('An earlier wallet refund has no original payment recorded. Reconcile that record before sending another refund.')
    }
    // Lock eligible payments in a fixed order, then read refund totals in a fresh statement after waiting for the locks.
    const conditions = source.kind === 'wallet' ? "p.purpose = 'wallet_topup'" : 'p.id = $2'
    const values = source.kind === 'wallet' ? [row.customer_id] : [row.customer_id, row.payment_id]
    const { rows: payments } = await q.query<Row>(`select p.id, p.provider_reference, p.amount_paise, p.paid_at from payments p
      where p.customer_id = $1 and p.method = 'phonepe' and p.status in ('paid', 'partially_refunded') and ${conditions}
      order by p.id ${lock ? 'for update of p' : ''}`, values)
    const ids = payments.map(p => p.id)
    const { rows: used } = await q.query<Row>(`select p.id,
      coalesce((select sum(f.amount_paise) from refunds f where f.payment_id = p.id), 0) +
      coalesce((select sum(a.amount_paise) from refund_attempts a where a.payment_id = p.id and a.status in ('created', 'unknown', 'pending')), 0) as used
      from payments p where p.id = any($1::uuid[])`, [ids])
    const reserved = new Map(used.map(r => [String(r.id), Number(r.used)]))
    payments.sort((a, b) => new Date(String(b.paid_at)).getTime() - new Date(String(a.paid_at)).getTime() || String(a.id).localeCompare(String(b.id)))
    const parts: RefundPlan['parts'] = []
    let remaining = amountPaise
    for (const payment of payments) {
      const take = Math.min(remaining, Math.max(0, Number(payment.amount_paise) - (reserved.get(String(payment.id)) ?? 0)))
      if (take > 0) parts.push({ paymentId: String(payment.id), merchantOrderId: String(payment.provider_reference), amountPaise: take })
      remaining -= take
      if (remaining === 0) break
    }
    if (remaining > 0) throw problem('The original PhonePe payments do not have enough money left to refund. Check earlier refunds and pending refunds first.')
    if (parts.length > 10) throw problem('This refund needs more than 10 original payments. Ask your developer to review it.')
    return { ...base, amountPaise, parts }
  }

  return {
    preview: source => planIn(database, source),
    batch: source => batchIn(database, source),
    reserve: (source, expected, actor) => withTransaction(database, async client => {
      const plan = await planIn(client, source, true)
      // Retrying a confirmation that already committed returns its existing operation, even if the review is now stale.
      if (plan.batch && plan.batch.status !== 'failed') return plan.batch
      if (fingerprint(plan) !== expected) throw new AppError(409, 'REFUND_REVIEW_CHANGED', 'The refundable amount changed. Close this window and review it again.')
      const batchId = plan.batch?.id ?? randomUUID()
      if (!plan.batch) await client.query(`insert into refund_batches (id, source_kind, source_id, customer_id, amount_paise, approved_by)
        values ($1, $2, $3, $4, $5, $6)`, [batchId, source.kind, source.id, plan.customerId, plan.amountPaise, actor.adminId])
      else await client.query("update refund_batches set status = 'processing', approved_by = $2, updated_at = now() where id = $1", [batchId, actor.adminId])
      for (const part of plan.parts) {
        const id = randomUUID()
        await client.query(`insert into refund_attempts (id, batch_id, payment_id, merchant_refund_id, amount_paise, approved_by)
          values ($1, $2, $3, $4, $5, $6)`, [id, batchId, part.paymentId, `SRMR${id.replaceAll('-', '')}`, part.amountPaise, actor.adminId])
      }
      await client.query('insert into admin_audit_log (admin_user_id, action, details, ip_address) values ($1, $2, $3::jsonb, $4)',
        [actor.adminId, 'refund_approved', JSON.stringify({ batchId, source, amountPaise: plan.amountPaise, parts: plan.parts }), actor.ip])
      return (await batchIn(client, source)) as RefundBatch
    }),

    async claim(id) {
      // Commit the uncertainty BEFORE contacting PhonePe. No other request may send this attempt, even after a crash.
      const result = await database.query("update refund_attempts set status = 'unknown', checked_at = now() where id = $1 and status = 'created'", [id])
      return result.rowCount === 1
    },

    save: (id, result) => withTransaction(database, async client => {
      const { rows: found } = await client.query<Row>('select batch_id from refund_attempts where id = $1', [id])
      if (!found[0]) throw new AppError(404, 'REFUND_NOT_FOUND', 'That refund was not found.')
      // Serialize all results for a batch so final completion cannot be missed when two parts finish together.
      const { rows: batches } = await client.query<Row>('select id, source_kind, source_id, customer_id, amount_paise, status from refund_batches where id = $1 for update', [found[0].batch_id])
      const batch = batches[0] as Row
      const { rows } = await client.query<Row>('select id, payment_id, amount_paise, status, approved_by, provider_reference from refund_attempts where id = $1 for update', [id])
      const attempt = rows[0] as Row
      if (result.amountPaise !== Number(attempt.amount_paise)) throw problem('PhonePe returned a different refund amount. The refund needs review; do not send it again.')
      if (attempt.provider_reference && attempt.provider_reference !== result.providerRefundId) throw problem('PhonePe returned a different refund reference. Do not send the refund again.')
      if (attempt.status !== 'completed' && attempt.status !== 'failed') {
        const status = result.state === 'COMPLETED' ? 'completed' : result.state === 'FAILED' ? 'failed' : 'pending'
        await client.query('update refund_attempts set status = $2, provider_reference = $3, error_code = $4, checked_at = now() where id = $1', [id, status, result.providerRefundId, result.errorCode])
        if (status === 'completed') {
          await client.query('select id from payments where id = $1 for update', [attempt.payment_id])
          const { rows: adjustment } = batch.source_kind === 'adjustment'
            ? await client.query<Row>('select order_id, reason from prepaid_adjustments where id = $1', [batch.source_id]) : { rows: [] }
          await client.query(`insert into refunds (payment_id, order_id, customer_id, amount_paise, reason, provider_reference, recorded_by, wallet_refund_request_id, refund_attempt_id)
            values ($1, $2, $3, $4, $5, $6, $7, $8, $9) on conflict (refund_attempt_id) do nothing`,
          [attempt.payment_id, adjustment[0]?.order_id ?? null, batch.customer_id, attempt.amount_paise, String(adjustment[0]?.reason ?? 'Wallet refund').slice(0, 300), result.providerRefundId, attempt.approved_by, batch.source_kind === 'wallet' ? batch.source_id : null, id])
          const { rows: totals } = await client.query<Row>('select p.amount_paise, coalesce((select sum(f.amount_paise) from refunds f where f.payment_id = p.id), 0) as refunded from payments p where p.id = $1', [attempt.payment_id])
          const paymentState = Number(totals[0]?.refunded) >= Number(totals[0]?.amount_paise) ? 'refunded' : 'partially_refunded'
          await client.query('update payments set status = $2, updated_at = now() where id = $1', [attempt.payment_id, paymentState])
          if (adjustment[0]?.order_id) await client.query(`update orders o set payment_status = case
            when coalesce((select sum(f.amount_paise) from refunds f where f.order_id = o.id), 0) >= o.total_paise then 'refunded'
            else 'partially_refunded' end, updated_at = now() where o.id = $1`, [adjustment[0].order_id])
        }
        await client.query('insert into admin_audit_log (admin_user_id, action, details) values ($1, $2, $3::jsonb)',
          [attempt.approved_by, `refund_${status}`, JSON.stringify({ batchId: batch.id, attemptId: id, providerReference: result.providerRefundId, amountPaise: result.amountPaise })])
      }
      const { rows: totals } = await client.query<Row>(`select coalesce(sum(amount_paise) filter (where status = 'completed'), 0) as completed,
        count(*) filter (where status in ('created', 'unknown', 'pending')) as active from refund_attempts where batch_id = $1`, [batch.id])
      const status = Number(totals[0]?.completed) === Number(batch.amount_paise) ? 'completed' : Number(totals[0]?.active) > 0 ? 'processing' : 'failed'
      await client.query('update refund_batches set status = $2, updated_at = now() where id = $1', [batch.id, status])
      if (status === 'completed') {
        if (batch.source_kind === 'wallet') await client.query(`update wallet_refund_requests set status = 'sent', handled_at = now(), completed_at = now(),
          handled_by = $2, provider_reference = $3 where id = $1`, [batch.source_id, attempt.approved_by, result.providerRefundId])
        else await client.query("update prepaid_adjustments set status = 'applied', updated_at = now() where id = $1", [batch.source_id])
      }
      return (await batchIn(client, { kind: batch.source_kind as RefundSource['kind'], id: String(batch.source_id) })) as RefundBatch
    }),

    async byMerchantId(id) {
      const { rows } = await database.query<Row>(`${ATTEMPTS} where a.merchant_refund_id = $1 or a.provider_reference = $1 limit 1`, [id])
      return rows[0] ? attemptOf(rows[0]) : null
    },
    async unfinished() {
      const { rows } = await database.query<Row>(`${ATTEMPTS} where a.status in ('created', 'unknown', 'pending')
        and (a.checked_at is null or a.checked_at < now() - interval '1 minute') order by a.checked_at nulls first, a.id limit 10`)
      return rows.map(attemptOf)
    },
    async defer(id) { await database.query('update refund_attempts set checked_at = now() where id = $1', [id]) },
  }
}
