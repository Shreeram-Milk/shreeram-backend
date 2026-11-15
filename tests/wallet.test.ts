import request from 'supertest'
import { describe, expect, it } from 'vitest'
import { adminGet, adminSend, adminSignedIn, bearer, customerSignUp, milkOrder, shop } from './checkout-helpers.js'
import { createTestApi, type TestApi } from './fakes.js'

const wallet = (api: TestApi, token: string) => request(api.app).get('/customer/wallet').set(bearer(token))
const topUp = (api: TestApi, token: string, amountPaise: number, key: string) => request(api.app).post('/customer/wallet/top-ups').set(bearer(token)).send({ amountPaise, idempotencyKey: key })
const confirm = (api: TestApi, token: string, merchantOrderId: string) => request(api.app).post(`/customer/payments/${merchantOrderId}/confirm`).set(bearer(token))
const askRefund = (api: TestApi, token: string, key: string) => request(api.app).post('/customer/wallet/refund-requests').set(bearer(token)).send({ idempotencyKey: key })
const placeWithWallet = (api: TestApi, token: string, body: object) => request(api.app).post('/customer/orders').set(bearer(token)).send({ ...body, payWith: 'wallet' })

/** A prepaid customer who added ₹500 with PhonePe (confirmed). */
async function funded(api: TestApi, phone = '9824612345') {
  const customer = await customerSignUp(api, phone)
  const started = await topUp(api, customer.token, 50_000, `top-${phone}`)
  expect(started.status).toBe(201)
  await confirm(api, customer.token, started.body.payment.merchantOrderId)
  return customer
}

describe('adding money to the wallet', () => {
  it('adds money only once PhonePe confirms, and only once however often it is confirmed', async () => {
    const api = await createTestApi()
    const { token } = await customerSignUp(api, '9824612345')
    api.phonePe.control.autoComplete = false
    const started = await topUp(api, token, 50_000, 'top-once')
    expect(started.status).toBe(201)
    const { merchantOrderId } = started.body.payment
    expect((await wallet(api, token)).body.wallet).toMatchObject({ enabled: true, balancePaise: 0 })

    api.phonePe.set(merchantOrderId, { state: 'COMPLETED' })
    await Promise.all([confirm(api, token, merchantOrderId), confirm(api, token, merchantOrderId), api.paymentService.reconcile()])
    await confirm(api, token, merchantOrderId)
    expect((await wallet(api, token)).body.wallet).toMatchObject({ balancePaise: 50_000, roomPaise: 950_000 })
    expect(api.orders.wallet.filter(entry => entry.type === 'top_up')).toHaveLength(1)
  })

  it('refuses less than ₹100, more than the wallet can hold, and credit customers', async () => {
    const api = await createTestApi()
    const { token, customerId } = await funded(api)
    expect((await topUp(api, token, 5_000, 'too-small')).status).toBe(400)
    const over = await topUp(api, token, 960_000, 'too-big-1')
    expect(over.status).toBe(409)
    expect(over.body.error).toMatchObject({ code: 'WALLET_LIMIT', details: { roomPaise: 950_000 } })

    const customer = api.customerAuth.customers.get(customerId)
    if (customer) customer.customerType = 'credit'
    expect((await topUp(api, token, 20_000, 'credit-customer')).body.error.code).toBe('WALLET_NOT_AVAILABLE')
    expect((await wallet(api, token)).body.wallet).toMatchObject({ enabled: false, balancePaise: 50_000 })
  })
})

describe('wallet switched off', () => {
  it('refuses adding money and shows the wallet as off, but a balance can still be asked back', async () => {
    const api = await createTestApi()
    const { token } = await funded(api)
    process.env.WALLET_ENABLED = 'false'
    try {
      expect((await wallet(api, token)).body.wallet).toMatchObject({ enabled: false, balancePaise: 50_000 })
      expect((await topUp(api, token, 20_000, 'while-off')).body.error.code).toBe('WALLET_NOT_AVAILABLE')
      expect((await askRefund(api, token, 'refund-while-off')).status).toBe(201)
    } finally { process.env.WALLET_ENABLED = 'true' }
  })
})

describe('paying for orders from the wallet', () => {
  it('takes the order total from the wallet and puts it back, once, when the order is cancelled', async () => {
    const api = await createTestApi()
    const s = await shop(api)
    const { token, addressId } = await funded(api)
    const placed = await placeWithWallet(api, token, milkOrder(s, addressId, 'wallet-order-1'))
    expect(placed.status).toBe(201)
    expect(placed.body.orders).toEqual([expect.objectContaining({ paymentMethod: 'wallet', paymentStatus: 'paid', totalPaise: 7000 })])
    expect((await wallet(api, token)).body.wallet.balancePaise).toBe(43_000)

    // The same press again finds the same order and charges nothing more.
    expect((await placeWithWallet(api, token, milkOrder(s, addressId, 'wallet-order-1'))).body.orders).toHaveLength(1)
    expect((await wallet(api, token)).body.wallet.balancePaise).toBe(43_000)

    const orderId = placed.body.orders[0].id as string
    expect((await request(api.app).post(`/customer/orders/${orderId}/cancel`).set(bearer(token)).send({ reason: 'Changed my mind' })).status).toBe(200)
    expect((await wallet(api, token)).body.wallet.balancePaise).toBe(50_000)
    expect(api.orders.wallet.filter(entry => entry.type === 'order_return')).toHaveLength(1)
    expect(api.orders.adjustments).toHaveLength(0)
  })

  it('refuses an order the wallet cannot cover and changes nothing', async () => {
    const api = await createTestApi()
    const s = await shop(api)
    const { token, addressId } = await customerSignUp(api, '9824612345')
    const refused = await placeWithWallet(api, token, milkOrder(s, addressId, 'empty-wallet'))
    expect(refused.status).toBe(409)
    expect(refused.body.error).toMatchObject({ code: 'WALLET_BALANCE_LOW', details: { balancePaise: 0, neededPaise: 7000 } })
    expect(api.orders.orders).toHaveLength(0)
  })

  it('lets staff return a missed order\'s money to the wallet, once', async () => {
    const api = await createTestApi()
    const s = await shop(api)
    const { token, addressId } = await funded(api)
    const orderId = (await placeWithWallet(api, token, milkOrder(s, addressId, 'missed-order'))).body.orders[0].id as string
    const cookie = await adminSignedIn(api)
    expect((await adminSend(api, cookie, 'post', `/admin/orders/${orderId}/status`, { status: 'missed', note: '' })).status).toBe(200)
    expect((await wallet(api, token)).body.wallet.balancePaise).toBe(43_000)
    expect((await adminSend(api, cookie, 'post', `/admin/orders/${orderId}/return-money`, { reason: 'Nobody at home' })).status).toBe(200)
    expect((await wallet(api, token)).body.wallet.balancePaise).toBe(50_000)
    expect((await adminSend(api, cookie, 'post', `/admin/orders/${orderId}/return-money`, { reason: 'Again' })).body.error.code).toBe('MONEY_ALREADY_RETURNED')
  })
})

describe('refunds', () => {
  it('sets the whole balance aside, allows one open request, and staff mark it sent with the PhonePe reference', async () => {
    const api = await createTestApi()
    const { token } = await funded(api)
    const asked = await askRefund(api, token, 'refund-key-1')
    expect(asked.status).toBe(201)
    expect(asked.body.request).toMatchObject({ amountPaise: 50_000, status: 'requested' })
    expect((await askRefund(api, token, 'refund-key-1')).body.request.id).toBe(asked.body.request.id)
    expect((await askRefund(api, token, 'refund-key-2')).body.error.code).toBe('REFUND_ALREADY_REQUESTED')
    expect((await wallet(api, token)).body.wallet).toMatchObject({ balancePaise: 0, openRefund: { amountPaise: 50_000 } })

    const cookie = await adminSignedIn(api)
    const queue = await adminGet(api, cookie, '/admin/wallet/refund-requests?status=requested')
    expect(queue.body.items).toHaveLength(1)
    const detail = await adminGet(api, cookie, `/admin/wallet/refund-requests/${asked.body.request.id}`)
    expect(detail.body.request.topUps).toEqual([expect.objectContaining({ amountPaise: 50_000, refundedPaise: 0, leftPaise: 50_000 })])
    const paymentId = detail.body.request.topUps[0].paymentId as string
    expect(detail.body.request.suggested).toEqual([{ paymentId, amountPaise: 50_000 }])
    expect(detail.body.request.totals).toMatchObject({ addedPaise: 50_000, waitingPaise: 50_000, balancePaise: 0 })
    const url = `/admin/wallet/refund-requests/${asked.body.request.id}/sent`
    expect((await adminSend(api, cookie, 'post', url, { parts: [{ paymentId, amountPaise: 50_000, providerReference: '' }] })).status).toBe(400)
    expect((await adminSend(api, cookie, 'post', url, { parts: [{ paymentId, amountPaise: 40_000, providerReference: 'PPRF123' }] })).body.error.code).toBe('REFUND_PARTS_MISMATCH')
    const sent = await adminSend(api, cookie, 'post', url, { parts: [{ paymentId, amountPaise: 50_000, providerReference: 'PPRF123' }] })
    expect(sent.body.request).toMatchObject({ status: 'sent', providerReference: 'PPRF123', parts: [expect.objectContaining({ paymentId, amountPaise: 50_000, providerReference: 'PPRF123' })] })
    expect((await adminSend(api, cookie, 'post', `/admin/wallet/refund-requests/${asked.body.request.id}/cancel`, { note: 'Too late' })).body.error.code).toBe('REFUND_NOT_OPEN')
    expect((await wallet(api, token)).body.wallet).toMatchObject({ balancePaise: 0, openRefund: null })
  })

  it('puts the money back in the wallet when staff cancel a request', async () => {
    const api = await createTestApi()
    const { token } = await funded(api)
    const id = (await askRefund(api, token, 'refund-cancel')).body.request.id as string
    const cookie = await adminSignedIn(api)
    expect((await adminSend(api, cookie, 'post', `/admin/wallet/refund-requests/${id}/cancel`, { note: 'Customer asked to keep it' })).body.request.status).toBe('cancelled')
    expect((await wallet(api, token)).body.wallet).toMatchObject({ balancePaise: 50_000, openRefund: null })
  })

  it('keeps a full record: what came in, what went out, and which payment each refund went back to', async () => {
    const api = await createTestApi()
    const s = await shop(api)
    const { token, addressId, customerId } = await funded(api)
    const second = await topUp(api, token, 50_000, 'top-second')
    await confirm(api, token, second.body.payment.merchantOrderId)
    expect((await placeWithWallet(api, token, milkOrder(s, addressId, 'wallet-order-r'))).status).toBe(201)
    const askedFirst = (await askRefund(api, token, 'refund-first')).body.request
    expect(askedFirst.amountPaise).toBe(93_000)

    const cookie = await adminSignedIn(api)
    const detail = (await adminGet(api, cookie, `/admin/wallet/refund-requests/${askedFirst.id}`)).body.request
    // Newest payment first, the rest from the older one: PhonePe never refunds more than a payment.
    expect(detail.suggested.map((part: { amountPaise: number }) => part.amountPaise)).toEqual([50_000, 43_000])
    expect(detail.untrackedPaise).toBe(0)
    const [newest, oldest] = detail.topUps as Array<{ paymentId: string }>
    const url = `/admin/wallet/refund-requests/${askedFirst.id}/sent`
    expect((await adminSend(api, cookie, 'post', url, { parts: [{ paymentId: newest?.paymentId, amountPaise: 93_000, providerReference: 'R1' }] })).body.error.code).toBe('REFUND_TOO_LARGE')
    expect((await adminSend(api, cookie, 'post', url, { parts: [{ paymentId: newest?.paymentId, amountPaise: 50_000, providerReference: 'R1' }, { paymentId: newest?.paymentId, amountPaise: 43_000, providerReference: 'R2' }] })).status).toBe(400)
    const sent = await adminSend(api, cookie, 'post', url, { parts: [{ paymentId: newest?.paymentId, amountPaise: 50_000, providerReference: 'R1' }, { paymentId: oldest?.paymentId, amountPaise: 43_000, providerReference: 'R2' }], note: 'Done' })
    expect(sent.body.request).toMatchObject({ status: 'sent', providerReference: 'R1, R2' })

    const record = (await adminGet(api, cookie, `/admin/wallet/customers/${customerId}`)).body.record
    expect(record.totals).toEqual({ addedPaise: 100_000, spentPaise: 7000, returnedPaise: 0, refundedPaise: 93_000, waitingPaise: 0, adjustedPaise: 0, balancePaise: 0 })
    expect(record.topUps.map((item: { leftPaise: number }) => item.leftPaise)).toEqual([0, 7000])
    expect(record.refunds).toEqual([expect.objectContaining({ amountPaise: 93_000, status: 'sent', parts: [expect.objectContaining({ amountPaise: 50_000 }), expect.objectContaining({ amountPaise: 43_000 })] })])

    const list = (await adminGet(api, cookie, '/admin/wallet/customers')).body
    expect(list.items).toEqual([expect.objectContaining({ customerId, addedPaise: 100_000, refundedPaise: 93_000, balancePaise: 0 })])
    expect(list.overview).toMatchObject({ heldPaise: 0, waitingCount: 0, refundedPaise: 93_000 })
    expect((await adminGet(api, cookie, '/admin/wallet/customers?show=waiting')).body.total).toBe(0)

    const mine = (await request(api.app).get('/customer/wallet/refund-requests').set(bearer(token))).body.requests
    expect(mine).toEqual([expect.objectContaining({ amountPaise: 93_000, status: 'sent', completedAt: null })])
  })

  it('refuses a refund of an empty wallet', async () => {
    const api = await createTestApi()
    const { token } = await customerSignUp(api, '9824612345')
    expect((await askRefund(api, token, 'refund-empty')).body.error.code).toBe('WALLET_EMPTY')
  })
})

describe('staff corrections', () => {
  it('needs a reason and never takes a wallet below zero', async () => {
    const api = await createTestApi()
    const { token, customerId } = await funded(api)
    const cookie = await adminSignedIn(api)
    expect((await adminSend(api, cookie, 'post', `/admin/wallet/customers/${customerId}/adjustments`, { direction: 'credit', amountPaise: 1000, reason: '' })).status).toBe(400)
    expect((await adminSend(api, cookie, 'post', `/admin/wallet/customers/${customerId}/adjustments`, { direction: 'debit', amountPaise: 60_000, reason: 'Too much' })).body.error.code).toBe('WALLET_BALANCE_LOW')
    expect((await adminSend(api, cookie, 'post', `/admin/wallet/customers/${customerId}/adjustments`, { direction: 'credit', amountPaise: 1000, reason: 'Goodwill' })).body.wallet.balancePaise).toBe(51_000)
    const history = await request(api.app).get('/customer/wallet/entries').set(bearer(token))
    expect(history.body.items.map((entry: { type: string }) => entry.type)).toEqual(['manual_adjustment', 'top_up'])
  })
})
