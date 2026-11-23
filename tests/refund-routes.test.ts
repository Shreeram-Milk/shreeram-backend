import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app.js'
import { createAuthService } from '../src/modules/auth/service.js'
import { createAdminRefundRouter } from '../src/modules/refunds/routes.js'
import type { RefundService } from '../src/modules/refunds/service.js'
import { ADMIN_ORIGIN, PASSWORD, SECRET, createTestApi } from './fakes.js'

const path = '/admin/refunds/adjustment/7f8a0949-7375-4c59-b35d-bdc7aaa871f3'
async function setup() {
  const api = await createTestApi()
  const auth = createAuthService({ repository: api.auth.repository, sender: { async sendLoginCode() {} }, audit: async () => {}, secret: SECRET, now: api.clock.now })
  const refunds: RefundService = {
    review: vi.fn(async () => ({ plan: { source: { kind: 'adjustment' as const, id: path.split('/')[4]! }, customerId: 'customer', customerName: 'Name', customerContact: '', amountPaise: 5000, reason: '', parts: [], batch: null }, reviewToken: 'token', expiresAt: '2026-11-23T00:00:00Z' })),
    confirm: vi.fn(async () => ({ id: 'b1', source: { kind: 'adjustment' as const, id: 'id' }, customerId: 'customer', amountPaise: 5000, status: 'processing' as const, attempts: [] })),
    check: vi.fn(), webhook: vi.fn(), reconcile: vi.fn(),
  }
  await request(api.app).post('/admin/auth/login').set('Origin', ADMIN_ORIGIN).send({ email: 'owner@example.com', password: PASSWORD })
  const login = await request(api.app).post('/admin/auth/verify').set('Origin', ADMIN_ORIGIN).send({ email: 'owner@example.com', code: api.sentCodes.at(-1)?.code })
  const cookie = String(login.headers['set-cookie']?.[0]).split(';')[0]!
  const app = createApp({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', CORS_ORIGINS: [ADMIN_ORIGIN], RATE_LIMIT_PER_MINUTE: 1000 }, routes(app) { app.use('/admin/refunds', createAdminRefundRouter({ auth, refunds, allowedOrigins: [ADMIN_ORIGIN] })) } })
  const post = (suffix: string, body: object) => request(app).post(`${path}/${suffix}`).set('Origin', ADMIN_ORIGIN).set('Cookie', cookie).send(body)
  return { app, post, refunds }
}

describe('refund confirmation security boundary', () => {
  it('requires a session and trusted origin', async () => {
    const f = await setup()
    expect((await request(f.app).post(`${path}/review`).set('Origin', ADMIN_ORIGIN)).status).toBe(401)
    expect((await request(f.app).post(`${path}/review`).set('Origin', 'https://other.example')).status).toBe(403)
    expect(f.refunds.review).not.toHaveBeenCalled()
  })
  it('rejects missing acknowledgement, missing password and client-supplied amounts before confirmation', async () => {
    const f = await setup()
    for (const body of [{ reviewToken: 'token', password: PASSWORD }, { reviewToken: 'token', acknowledged: true }, { reviewToken: 'token', password: PASSWORD, acknowledged: true, amountPaise: 1 }]) {
      expect((await f.post('confirm', body)).status).toBe(400)
    }
    expect(f.refunds.confirm).not.toHaveBeenCalled()
  })
  it('checks the admin password on the server and locks repeated wrong guesses', async () => {
    const f = await setup()
    const wrong = { reviewToken: 'token', password: 'wrong', acknowledged: true }
    expect((await f.post('confirm', wrong)).body.error.code).toBe('REFUND_PASSWORD_INVALID')
    for (let i = 0; i < 4; i++) await f.post('confirm', wrong)
    expect((await f.post('confirm', { ...wrong, password: PASSWORD })).body.error.code).toBe('ACCOUNT_LOCKED')
    expect(f.refunds.confirm).not.toHaveBeenCalled()
  })
  it('only a verified confirmation calls the refund service, with the authenticated admin and session binding', async () => {
    const f = await setup()
    expect((await f.post('review', {})).status).toBe(200)
    expect(f.refunds.confirm).not.toHaveBeenCalled()
    expect((await f.post('confirm', { reviewToken: 'token', password: PASSWORD, acknowledged: true })).status).toBe(202)
    expect(f.refunds.confirm).toHaveBeenCalledWith(expect.objectContaining({ kind: 'adjustment' }), 'token', expect.objectContaining({ adminId: expect.any(String), sessionHash: expect.stringMatching(/^[0-9a-f]{64}$/) }))
  })
})
