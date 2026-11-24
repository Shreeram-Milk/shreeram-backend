import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { createApp } from '../src/app.js'
import { loadEnv } from '../src/config/env.js'
import type { Database } from '../src/db/pool.js'
import type { CustomerAuthService } from '../src/modules/customer-auth/service.js'
import type { CustomerAddressRepository } from '../src/modules/customer-addresses/repository.js'
import { createAddressRefinementRouter } from '../src/modules/address-refinement/routes.js'
import { createCloudflareAddressProvider, type AddressText } from '../src/modules/address-refinement/provider.js'

const id = 'c0122622-7c27-40a8-861c-3784e74cab9e'
const details = { building: '', towerWing: 'B', floor: '', unit: '203', lane: '' }
const address = { id, line1: 'Shreeji Heights, B tower 203', line2: '', landmark: '', city: 'Gandhinagar', pinCode: '382007', recipientName: 'PRIVATE PERSON', recipientPhone: 'PRIVATE PHONE', deliveryDetails: details }
const proposal = { deliveryDetails: details }
function providerResponse(content: unknown) { return new Response(JSON.stringify({ success: true, result: { choices: [{ message: { content: JSON.stringify(content) } }] } })) }
function setup(enabled = true) {
  const auth = { authenticate: vi.fn(async (token: string) => token === 'valid' ? { id: 'customer' } : null) } as unknown as CustomerAuthService
  const addresses = { find: vi.fn(async () => address) } as unknown as CustomerAddressRepository
  const cache = new Map<string, unknown>()
  const query = vi.fn(async (sql: string, values: unknown[]) => {
    if (sql.startsWith('select')) return { rows: cache.has(String(values[1])) ? [{ suggestion: cache.get(String(values[1])) }] : [] }
    cache.set(String(values[1]), JSON.parse(String(values[3])) as unknown)
    return { rows: [] }
  })
  const database = { query } as unknown as Database
  const provider = vi.fn(async (_address: AddressText) => proposal)
  const app = createApp({ env: { NODE_ENV: 'test', LOG_LEVEL: 'silent', CORS_ORIGINS: [], RATE_LIMIT_PER_MINUTE: 1000 }, routes(app) {
    app.use('/customer', createAddressRefinementRouter({ auth, addresses, database, provider: enabled ? provider : undefined }))
  } })
  const post = (body: object = { consented: true }) => request(app).post(`/customer/addresses/${id}/refinement`).set('Authorization', 'Bearer valid').send(body)
  return { app, addresses, provider, query, post }
}
describe('optional address extraction', () => {
  it('is disabled by default and requires account settings to enable', () => {
    expect(loadEnv({}).ADDRESS_AI_ENABLED).toBe(false)
    expect(() => loadEnv({ ADDRESS_AI_ENABLED: 'true' })).toThrow(/CLOUDFLARE_ACCOUNT_ID/)
    expect(() => loadEnv({ CLOUDFLARE_ACCOUNT_ID: 'bad/id' })).toThrow(/account id/)
  })
  it('excludes names and phones and preserves known tower/unit even if the model differs', async () => {
    const fetcher = vi.fn(async () => providerResponse({ deliveryDetails: { ...details, towerWing: 'A', unit: '999' } }))
    const provider = createCloudflareAddressProvider({ accountId: 'a'.repeat(32), token: 'SECRET', fetcher: fetcher as typeof fetch })
    expect(await provider(address)).toEqual(proposal)
    const sent = fetcher.mock.calls as unknown as [string, RequestInit][]
    expect(sent[0]![1].body).not.toContain('PRIVATE')
    expect(sent[0]![1].body).not.toContain('SECRET')
    expect(String(sent[0]![1].body)).toContain('max_completion_tokens')
  })
  it('rejects extra fields such as guessed PIN and rejects oversized content', async () => {
    const provider = (response: Response) => createCloudflareAddressProvider({ accountId: 'b'.repeat(32), token: 'SECRET', fetcher: vi.fn(async () => response) as typeof fetch })(address)
    await expect(provider(providerResponse({ ...proposal, pinCode: '382010' }))).rejects.toThrow()
    await expect(provider(providerResponse({ deliveryDetails: { ...details, lane: 'x'.repeat(101) } }))).rejects.toThrow()
    await expect(provider(new Response('x'.repeat(40_000)))).rejects.toThrow(/Oversized/)
  })
  it.each([401, 429, 500])('does not expose upstream secrets or responses on HTTP %s', async (status) => {
    const provider = createCloudflareAddressProvider({ accountId: 'c'.repeat(32), token: 'SECRET', fetcher: vi.fn(async () => new Response('secret upstream detail', { status })) as typeof fetch })
    await expect(provider(address)).rejects.toThrow('Address provider unavailable')
  })
  it('requires login and explicit consent before any provider or database access', async () => {
    const { app, post, provider, query } = setup()
    expect((await request(app).post(`/customer/addresses/${id}/refinement`).send({ consented: true })).status).toBe(401)
    expect((await post({ consented: false })).status).toBe(400)
    expect(provider).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
  })
  it('returns unavailable without touching addresses when disabled', async () => {
    const { app, post, addresses } = setup(false)
    expect((await request(app).get('/customer/address-refinement/status').set('Authorization', 'Bearer valid')).body).toEqual({ available: false })
    expect((await post()).status).toBe(503)
    expect(addresses.find).not.toHaveBeenCalled()
  })
  it('checks ownership before consulting cache/provider', async () => {
    const { addresses, post, provider, query } = setup()
    vi.mocked(addresses.find).mockResolvedValueOnce(null)
    expect((await post()).status).toBe(404)
    expect(addresses.find).toHaveBeenCalledWith('customer', id)
    expect(provider).not.toHaveBeenCalled()
    expect(query).not.toHaveBeenCalled()
  })
  it('caches a validated suggestion but never updates the saved address; changed text invalidates it', async () => {
    const { addresses, post, provider, query } = setup()
    const first = await post()
    expect(first.status).toBe(200)
    expect(first.body.requiresReview).toBe(true)
    expect(first.body.addressFingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect((await post()).status).toBe(200)
    expect(provider).toHaveBeenCalledTimes(1)
    vi.mocked(addresses.find).mockResolvedValueOnce({ ...address, line2: 'second entrance' } as Awaited<ReturnType<CustomerAddressRepository['find']>>)
    expect((await post()).status).toBe(200)
    expect(provider).toHaveBeenCalledTimes(2)
    expect(query.mock.calls.some(([sql]) => sql.includes('update customer_addresses'))).toBe(false)
  })
  it('fails back to manual entry on malformed output, timeout or quota with no address write', async () => {
    const { post, provider, query } = setup()
    provider.mockRejectedValueOnce(new Error('PRIVATE upstream auth details'))
    const result = await post()
    expect(result.status).toBe(503)
    expect(JSON.stringify(result.body)).not.toContain('PRIVATE')
    expect(query.mock.calls).toHaveLength(1)
  })
})
