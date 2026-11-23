import { describe, expect, it, vi } from 'vitest'
import type { Database } from '../src/db/pool.js'
import { createRefundRepository } from '../src/modules/refunds/repository.js'

const source = { kind: 'adjustment' as const, id: 'adjustment-1' }
/** A scripted database driver, never connected to a real database. */
function tape(...answers: Array<Array<Record<string, unknown>>>) {
  const statements: string[] = []
  const query = vi.fn(async (sql: string) => {
    statements.push(sql)
    if (['begin', 'commit', 'rollback'].includes(sql)) return { rows: [], rowCount: 0 }
    const rows = answers.shift()
    if (!rows) throw new Error(`Unexpected SQL: ${sql}`)
    return { rows, rowCount: rows.length }
  })
  const release = vi.fn()
  const database = { query, connect: async () => ({ query, release }) } as unknown as Database
  return { database, statements, release }
}
const adjustment = { customer_id: 'customer-1', amount_paise: 10_000, status: 'pending', reason: 'Cancelled', payment_id: 'payment-1', adjustment_type: 'refund_pending', name: 'Name', contact: 'customer@example.com' }
const payment = { id: 'payment-1', provider_reference: 'SRM1', amount_paise: 50_000, paid_at: '2026-11-01' }

describe('refund reservations in Postgres', () => {
  it('counts completed refunds and pending reservations against the original payment capacity', async () => {
    const db = tape([adjustment], [], [payment], [{ id: 'payment-1', used: 45_000 }])
    await expect(createRefundRepository(db.database).preview(source)).rejects.toMatchObject({ code: 'REFUND_UNAVAILABLE' })
    expect(db.statements.some(sql => sql.includes("'created', 'unknown', 'pending'"))).toBe(true)
    expect(db.statements.some(sql => sql.includes('insert into'))).toBe(false)
  })
  it('rechecks availability after locking, rolls back when insufficient, and never writes a refund', async () => {
    const db = tape([adjustment], [{ id: 'customer-1' }], [], [payment], [{ id: 'payment-1', used: 45_000 }])
    await expect(createRefundRepository(db.database).reserve(source, 'old-review', { adminId: 'owner', ip: null })).rejects.toMatchObject({ code: 'REFUND_UNAVAILABLE' })
    expect(db.statements[0]).toBe('begin')
    expect(db.statements[1]).toContain('for update of a')
    expect(db.statements[2]).toContain('customers where id = $1 for update')
    expect(db.statements[4]).toContain('for update of p')
    expect(db.statements.at(-1)).toBe('rollback')
    expect(db.release).toHaveBeenCalledTimes(1)
    expect(db.statements.some(sql => sql.includes('insert into'))).toBe(false)
  })
  it('does not let an unlinked manual refund choose an arbitrary payment', async () => {
    const db = tape([{ ...adjustment, payment_id: null }], [])
    await expect(createRefundRepository(db.database).preview(source)).rejects.toMatchObject({ code: 'REFUND_UNAVAILABLE' })
    expect(db.statements.some(sql => sql.includes('from payments p'))).toBe(false)
  })
  it('does not repeat completed operations even when its source is no longer pending', async () => {
    const db = tape([{ ...adjustment, status: 'applied' }], [{ id: 'customer-1' }], [{ id: 'batch-1', customer_id: 'customer-1', amount_paise: 10_000, status: 'completed' }], [])
    const result = await createRefundRepository(db.database).reserve(source, 'original-review', { adminId: 'owner', ip: null })
    expect(result.status).toBe('completed')
    expect(db.statements.at(-1)).toBe('commit')
    expect(db.statements.some(sql => sql.includes('insert into'))).toBe(false)
  })

  it('reviews only the unpaid remainder of a partly completed batch after a confirmed failure', async () => {
    const db = tape([adjustment], [{ id: 'batch-1', customer_id: 'customer-1', amount_paise: 10_000, status: 'failed' }], [
      { id: 'a1', batch_id: 'batch-1', payment_id: 'payment-1', merchant_refund_id: 'SRMR1', amount_paise: 4000, status: 'completed', provider_reference: 'OMR1', error_code: '', merchant_order_id: 'SRM1' },
      { id: 'a2', batch_id: 'batch-1', payment_id: 'payment-1', merchant_refund_id: 'SRMR2', amount_paise: 6000, status: 'failed', provider_reference: 'OMR2', error_code: 'BANK_ERROR', merchant_order_id: 'SRM1' },
    ], [payment], [{ id: 'payment-1', used: 4000 }])
    const review = await createRefundRepository(db.database).preview(source)
    expect(review.amountPaise).toBe(6000)
    expect(review.parts).toEqual([{ paymentId: 'payment-1', merchantOrderId: 'SRM1', amountPaise: 6000 }])
    expect(db.statements.some(sql => sql.includes('insert into'))).toBe(false)
  })
})
