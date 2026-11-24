import request from 'supertest'
import { describe, expect, it, vi } from 'vitest'
import { addressInputSchema } from '../src/modules/customer-addresses/schema.js'
import { resolveDeliveryDetailsUpdate } from '../src/modules/customer-addresses/delivery-details.js'
import { buildRiderSheet, type RiderStopRow } from '../src/modules/production-planning/rider-sheet.js'
import { createTestApi } from './fakes.js'
import { customerSignUp, shop, milkOrder, bearer } from './checkout-helpers.js'
const details = { building: 'Sunrise', towerWing: 'A', floor: 'Ground', unit: '12', lane: '' }
const prior = { deliveryDetails: details, deliveryDetailsConfirmed: true }
const base = { recipientName: 'Asha', line1: 'Behind temple, blue gate', pinCode: '382010' }
describe('structured delivery details', () => {
  it('accepts missing details for old clients and permits real nonnumeric units/floors', () => {
    expect(addressInputSchema.parse(base).deliveryDetails).toBeUndefined()
    expect(addressInputSchema.parse({ ...base, deliveryDetails: { floor: 'Ground', unit: 'Blue gate' } }).deliveryDetails).toMatchObject({
      floor: 'Ground',
      unit: 'Blue gate',
      building: '',
    })
    expect(addressInputSchema.safeParse({ ...base, deliveryDetails: { secret: 'not allowed' } }).success).toBe(false)
    expect(addressInputSchema.safeParse({ ...base, deliveryDetails: { unit: '1'.repeat(101) } }).success).toBe(false)
    expect(addressInputSchema.safeParse({ ...base, deliveryDetailsConfirmed: 'yes' }).success).toBe(false)
  })
  it('preserves old client confirmation only when physical address and details did not change', () => {
    expect(resolveDeliveryDetailsUpdate(prior, {}, false)).toEqual(prior)
    expect(resolveDeliveryDetailsUpdate(prior, {}, true)).toEqual({ ...prior, deliveryDetailsConfirmed: false })
    expect(resolveDeliveryDetailsUpdate(prior, { deliveryDetails: { ...details, towerWing: 'B' } }, false).deliveryDetailsConfirmed).toBe(
      false,
    )
    expect(
      resolveDeliveryDetailsUpdate(prior, { deliveryDetails: { ...details, towerWing: 'B' }, deliveryDetailsConfirmed: true }, true)
        .deliveryDetailsConfirmed,
    ).toBe(true)
    expect(resolveDeliveryDetailsUpdate({}, {}, false)).toEqual({ deliveryDetails: {}, deliveryDetailsConfirmed: false })
  })
  it('keeps different towers, floors, and lanes separate without dropping quantities', () => {
    const stop: RiderStopRow = {
      orderId: '1',
      orderNumber: 'SRM-1',
      recipientName: 'Asha',
      recipientPhone: '',
      addressLine1: '12',
      addressLine2: 'Sunrise',
      landmark: '',
      city: 'Gandhinagar',
      pinCode: '382010',
      doorstepNote: '',
      kind: 'one_time',
      deliveryDetails: details,
      deliveryDetailsConfirmed: true,
      items: [{ productId: 'milk', variantId: 'litre', productName: 'Milk', variantName: '1 litre', quantity: 2 }],
    }
    const stops = [
      stop,
      { ...stop, orderId: '2', deliveryDetails: { ...details, towerWing: 'B' } },
      { ...stop, orderId: '3', deliveryDetails: { ...details, floor: '2' } },
      { ...stop, orderId: '4', deliveryDetails: { ...details, lane: 'Second lane' } },
      { ...stop, orderId: '5' },
    ]
    const sheet = buildRiderSheet({
      date: '2026-11-24',
      slot: { slotId: 'morning', name: 'Morning', startTime: '06:00', endTime: '09:00' },
      stops,
      closing: null,
      truncated: false,
      warnings: [],
      now: new Date(),
    })
    expect(sheet.stopCount).toBe(4)
    expect(sheet.load[0]?.quantity).toBe(10)
    expect(sheet.areas[0]?.stops.find((x) => x.orderIds.length === 2)?.items[0]?.quantity).toBe(4)
    expect(stops[0]?.items[0]?.quantity).toBe(2)
  })
  it('freezes delivery detail snapshots into new checkout orders while retaining old client compatibility', async () => {
    const api = await createTestApi()
    const s = await shop(api)
    const c = await customerSignUp(api, '9824612345')
    const customer = api.customerAuth.customers.get(c.customerId)!
    customer.customerType = 'credit'
    api.orders.creditLimits.set(c.customerId, 100000)
    const address = api.addressStore.rows.find((x) => x.id === c.addressId)!
    address.deliveryDetails = { ...details }
    address.deliveryDetailsConfirmed = true
    const place = vi.spyOn(api.orders.repository, 'placeOrders')
    const response = await request(api.app)
      .post('/customer/orders')
      .set(bearer(c.token))
      .send(milkOrder(s, c.addressId, 'delivery-details-snapshot'))
    expect(response.status).toBe(201)
    const snapshot = place.mock.calls[0]?.[1][0]
    expect(snapshot).toMatchObject({ deliveryDetails: details, deliveryDetailsConfirmed: true })
    address.deliveryDetails.towerWing = 'Changed later'
    expect(snapshot?.deliveryDetails?.towerWing).toBe('A')
  })
})
