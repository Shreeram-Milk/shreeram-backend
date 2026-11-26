import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app.js'
import type { AuthService } from '../src/modules/auth/service.js'
import type { CustomerAuthService } from '../src/modules/customer-auth/service.js'
import type { DeliveryPlaceRepository } from '../src/modules/delivery-places/repository.js'
import { createAdminDeliveryPlaceRouter, createCustomerDeliveryPlaceRouter } from '../src/modules/delivery-places/routes.js'

const origin = 'https://admin.example.test'
const id = 'c0122622-7c27-40a8-861c-3784e74cab9e'
function setup() {
  // Authentication and persistence are in-memory substitutes; no external connections.
  const auth = { authenticate: vi.fn(async (token: string) => token === 'valid' ? { id: 'owner', email: 'owner@example.test' } : null) } as unknown as AuthService
  const customerAuth = { authenticate: vi.fn(async (token: string) => token === 'valid' ? { id: 'signed-in-customer' } : null) } as unknown as CustomerAuthService
  const places = { search: vi.fn(async () => []), list: vi.fn(async () => ({ rows: [], total: 0 })), create: vi.fn(), update: vi.fn(), merge: vi.fn(), assign: vi.fn() } satisfies DeliveryPlaceRepository
  const external = vi.fn(async () => ({ places: [], status: "ready" as const }))
  const audit = vi.fn(async () => {})
  const app = createApp({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', CORS_ORIGINS: [origin], RATE_LIMIT_PER_MINUTE: 1000 }, routes(app) {
    app.use('/admin/delivery-places', createAdminDeliveryPlaceRouter({ auth, places, audit, allowedOrigins: [origin] }))
    app.use('/customer/delivery-places', createCustomerDeliveryPlaceRouter({ auth: customerAuth, places, external }))
  } })
  return { app, places, audit, external }
}
describe('delivery directory authorization boundaries', () => {
  it('rejects unauthenticated directory reads without reaching persistence', async () => {
    const { app, places } = setup()
    expect((await request(app).get('/admin/delivery-places')).status).toBe(401)
    expect((await request(app).get('/customer/delivery-places?pinCode=382007&kind=society')).status).toBe(401)
    expect(places.list).not.toHaveBeenCalled()
    expect(places.search).not.toHaveBeenCalled()
  })
  it('rejects cross-site mutation even with an admin cookie', async () => {
    const { app, places } = setup()
    const result = await request(app).post(`/admin/delivery-places/${id}/merge`).set('Cookie', 'sr_admin_session=valid').set('Origin', 'https://other.example.test').send({ targetId: id })
    expect(result.status).toBe(403)
    expect(places.merge).not.toHaveBeenCalled()
  })
  it('scopes customer suggestions to the authenticated customer, not query claims', async () => {
    const { app, places } = setup()
    const result = await request(app).get('/customer/delivery-places?pinCode=382007&kind=society&customerId=someone-else').set('Authorization', 'Bearer valid')
    expect(result.status).toBe(200)
    expect(result.headers['cache-control']).toBe('no-store')
    expect(places.search).toHaveBeenCalledWith('signed-in-customer', { pinCode: '382007', kind: 'society', search: '' })
  })
  it('rejects oversized lookups before querying', async () => {
    const { app, places } = setup()
    const result = await request(app).get('/admin/delivery-places?pageSize=1000').set('Cookie', 'sr_admin_session=valid')
    expect(result.status).toBe(400)
    expect(places.list).not.toHaveBeenCalled()
  })
  it('rejects malformed merge targets without sending writes', async () => {
    const { app, places, audit } = setup()
    const result = await request(app).post(`/admin/delivery-places/${id}/merge`).set('Cookie', 'sr_admin_session=valid').set('Origin', origin).send({ targetId: 'not-an-id' })
    expect(result.status).toBe(400)
    expect(places.merge).not.toHaveBeenCalled()
    expect(audit).not.toHaveBeenCalled()
  })
})


it('external suggestions are opt-in by the compatible app version, and require authentication', async () => {
  const { app, external } = setup()
  await request(app).get('/customer/delivery-places?pinCode=382007&kind=society&search=Shree').set('Authorization', 'Bearer valid')
  expect(external).not.toHaveBeenCalled()
  expect((await request(app).get('/customer/delivery-places?pinCode=382007&kind=society&search=Shree&external=1')).status).toBe(401)
  expect(external).not.toHaveBeenCalled()
  const result = await request(app).get('/customer/delivery-places?pinCode=382007&kind=society&search=Shree&external=1').set('Authorization', 'Bearer valid')
  expect(result.body.directoryStatus).toBe('ready')
  expect(external).toHaveBeenCalledWith({ pinCode: '382007', kind: 'society', search: 'Shree', external: '1' })
})
