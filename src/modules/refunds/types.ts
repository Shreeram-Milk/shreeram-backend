import { createHash } from 'node:crypto'

export type RefundSource = { kind: 'adjustment' | 'wallet'; id: string }
export type RefundPart = { paymentId: string; merchantOrderId: string; amountPaise: number }
export type RefundAttempt = RefundPart & {
  id: string; batchId: string; merchantRefundId: string
  status: 'created' | 'unknown' | 'pending' | 'completed' | 'failed'
  providerReference: string; errorCode: string
}
export type RefundBatch = {
  id: string; source: RefundSource; customerId: string; amountPaise: number
  status: 'processing' | 'completed' | 'failed'; attempts: RefundAttempt[]
}
export type RefundPlan = {
  source: RefundSource; customerId: string; customerName: string; customerContact: string
  amountPaise: number; reason: string; parts: RefundPart[]; batch: RefundBatch | null
}

/** Bind confirmation to the exact server-calculated allocation, including any earlier attempts. */
export const fingerprint = (plan: RefundPlan): string => createHash('sha256').update(JSON.stringify(plan)).digest('hex')
