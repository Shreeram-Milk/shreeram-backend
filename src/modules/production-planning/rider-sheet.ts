import type { AddressDeliveryDetails } from '../customer-addresses/delivery-details.js'
import type { DeliveryRouting } from '../delivery-routing/schema.js'
import type { AddressGrouping } from '../delivery-places/schema.js'
import { isFinal, type PlanWarning, type SlotClosing } from './rules.js'

/** One piece of an order a rider hands over. Gifts are included: they travel in the same crate. */
export type RiderItem = { productId: string; variantId: string; productName: string; variantName: string; quantity: number }
/** One house to visit, as the database gave it. */
export type RiderStopRow = AddressGrouping & AddressDeliveryDetails & {
  deliveryPlaceGroupId?: string | null; deliveryPlaceGroupName?: string
  deliveryPlaceStatus?: 'pending' | 'approved' | 'merged'
  deliveryRouting?: DeliveryRouting
  orderId: string; orderNumber: string; recipientName: string; recipientPhone: string
  addressLine1: string; addressLine2: string; landmark: string; city: string; pinCode: string; doorstepNote: string
  kind: 'one_time' | 'subscription' | 'trial'; items: RiderItem[]
}
/** One house on the sheet: all of its orders for this window. The rider app marks them delivered together through `orderIds`. */
export type RiderStop = RiderStopRow & { orderIds: string[] }
/** How many of one product size to load. */
export type LoadLine = RiderItem
/** One PIN code on the sheet: its houses in visiting order and what to keep aside for them. */
export type RiderArea = { pinCode: string; city: string; stops: RiderStop[]; load: LoadLine[] }
export type RiderSheetSlot = { slotId: string; name: string; startTime: string; endTime: string }
export type RiderSheet = {
  date: string; slot: RiderSheetSlot
  /** "final" once nobody can order into or cancel from this window any more; the same rule as production planning. */
  status: 'open' | 'final'; closesAt: string | null
  areas: RiderArea[]; load: LoadLine[]; stopCount: number
  /** True when the window had more open orders than one sheet holds; the sheet then lists only the first ones. */
  truncated: boolean
  warnings: PlanWarning[]
  routingStatus?: 'processing' | 'ready' | 'partial' | 'unavailable'
}

/** The most houses one sheet lists. A delivery window far beyond this is not expected; the sheet says so when it happens. */
export const RIDER_SHEET_LIMIT = 2000

/** Society or street names typed by customers differ in case and spacing; this makes "Shyam  flats" sort with "Shyam Flats". */
const normalized = (text: string) => text.trim().replace(/\s+/g, ' ').toLocaleLowerCase('en-IN')
const natural = (a: string, b: string) => normalized(a).localeCompare(normalized(b), 'en-IN', { numeric: true })

/** Within one PIN code: the same society or street together, then flat numbers in counting order (B-2 before B-10), then name. */
const visitingOrder = (a: RiderStop, b: RiderStop) =>
  natural(a.deliveryPlaceGroupName || a.deliveryPlaceName || a.locality || a.addressLine2, b.deliveryPlaceGroupName || b.deliveryPlaceName || b.locality || b.addressLine2) || natural(a.deliveryDetails?.lane ?? '', b.deliveryDetails?.lane ?? '') || natural(a.deliveryDetails?.building ?? '', b.deliveryDetails?.building ?? '') || natural(a.deliveryDetails?.towerWing ?? '', b.deliveryDetails?.towerWing ?? '') || natural(a.deliveryDetails?.floor ?? '', b.deliveryDetails?.floor ?? '') || natural(a.deliveryDetails?.unit ?? '', b.deliveryDetails?.unit ?? '') || natural(a.addressLine1, b.addressLine1) || natural(a.recipientName, b.recipientName) || a.orderNumber.localeCompare(b.orderNumber)

/** Same person, phone and address: one house, however many orders they placed for this window. */
const houseKey = (stop: RiderStopRow) =>
  JSON.stringify([stop.recipientName, stop.recipientPhone, stop.addressLine1, stop.addressLine2, stop.landmark, stop.pinCode, stop.addressKind ?? 'unspecified', stop.deliveryPlaceId ?? '', stop.deliveryPlaceName ?? '', stop.locality ?? '', stop.deliveryDetails?.building ?? '', stop.deliveryDetails?.towerWing ?? '', stop.deliveryDetails?.floor ?? '', stop.deliveryDetails?.unit ?? '', stop.deliveryDetails?.lane ?? ''].map(normalized))
/** A trial is worth flagging to the rider over a subscription, and a subscription over a one-off order. */
const KIND_WEIGHT: Record<RiderStopRow['kind'], number> = { trial: 2, subscription: 1, one_time: 0 }

/**
 * Orders for the same house in one window become one stop, so the rider sees one row with everything to hand over (quantities of
 * the same product size added up). The first order's number and note are kept. A different address stays a separate stop.
 */
function combineHouses(stops: RiderStopRow[]): RiderStop[] {
  const houses = new Map<string, RiderStop>()
  for (const stop of stops) {
    const key = houseKey(stop)
    const house = houses.get(key)
    if (!house) { houses.set(key, { ...stop, orderIds: [stop.orderId], items: stop.items.map(item => ({ ...item })) }); continue }
    house.orderIds.push(stop.orderId)
    for (const item of stop.items) {
      const same = house.items.find(line => line.productId === item.productId && line.variantId === item.variantId)
      if (same) same.quantity += item.quantity
      else house.items.push({ ...item })
    }
    if (KIND_WEIGHT[stop.kind] > KIND_WEIGHT[house.kind]) house.kind = stop.kind
    if (!house.doorstepNote) house.doorstepNote = stop.doorstepNote
  }
  return [...houses.values()]
}

function loadOf(stops: RiderStop[]): LoadLine[] {
  const lines = new Map<string, LoadLine>()
  for (const stop of stops) for (const item of stop.items) {
    const key = `${item.productId}|${item.variantId}`
    const line = lines.get(key)
    if (line) line.quantity += item.quantity
    else lines.set(key, { productId: item.productId, variantId: item.variantId, productName: item.productName, variantName: item.variantName, quantity: item.quantity })
  }
  return [...lines.values()].sort((a, b) => a.productName.localeCompare(b.productName) || natural(a.variantName, b.variantName))
}

/**
 * The rider sheet for one delivery window: every open local delivery, one section per PIN code (lowest first), houses in
 * visiting order (several orders for one house are one stop), and what to load for each section and for the whole sheet. Pure, so
 * it is easy to test.
 */
export function buildRiderSheet(input: { date: string; slot: RiderSheetSlot; stops: RiderStopRow[]; closing: SlotClosing | null; truncated: boolean; warnings: PlanWarning[]; now: Date }): RiderSheet {
  const houses = combineHouses(input.stops)
  const byPin = new Map<string, RiderStop[]>()
  for (const stop of houses) byPin.set(stop.pinCode, [...(byPin.get(stop.pinCode) ?? []), stop])
  const areas = [...byPin]
    .sort(([a], [b]) => a.localeCompare(b, 'en-IN', { numeric: true }))
    .map(([pinCode, stops]): RiderArea => {
      const ordered = [...stops].sort(visitingOrder)
      return { pinCode, city: ordered.find(stop => stop.city)?.city ?? '', stops: ordered, load: loadOf(ordered) }
    })
  const closesAt = input.closing?.closesAt ?? null
  return {
    date: input.date, slot: input.slot, status: isFinal(input.date, closesAt, input.now) ? 'final' : 'open', closesAt,
    areas, load: loadOf(houses), stopCount: houses.length, truncated: input.truncated, warnings: input.warnings,
  }
}
