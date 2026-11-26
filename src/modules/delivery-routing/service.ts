import { DELIVERY_ROUTING_MODEL } from './provider.js'
import { indiaClock } from '../delivery-brain/rules.js'
import type { RiderSheet } from '../production-planning/rider-sheet.js'
import type { RoutingCache } from './repository.js'
import type { RoutingProvider } from './provider.js'
import { batchSchema, fingerprint, routingInput, validateRouting, type BatchResult, type RoutingAddress } from './schema.js'

const MAX_ADDRESSES = 200
const hasConfirmedPlace = (stop: RiderSheet['areas'][number]['stops'][number]) => Boolean(stop.deliveryPlaceId && stop.deliveryPlaceStatus === 'approved' && stop.deliveryDetailsConfirmed)
type Job = { promise: Promise<void>; result?: BatchResult; failed?: boolean; at: number }
export function createDeliveryRouting({ cache, provider, now = () => new Date() }: { cache: RoutingCache; provider: RoutingProvider; now?: () => Date }) {
  const jobs = new Map<string, Job>()
  return async (sheet: RiderSheet): Promise<RiderSheet> => {
    // Confirmed saved places already have a stable identity and structured directions.
    // Spend the optional AI allowance only on addresses that still need interpretation.
    const all = sheet.areas.flatMap(area => area.stops).filter(stop => !hasConfirmedPlace(stop))
    if (!all.length) return { ...sheet, routingStatus: 'ready' }
    // Unique address versions, sorted independently of names, quantities, dates and report order.
    const unique = new Map(all.map(stop => { const input = routingInput(stop); return [fingerprint(input), input] }))
    const sorted = [...unique].sort(([a], [b]) => a.localeCompare(b))
    const addresses = sorted.slice(0, MAX_ADDRESSES).map(([, input], id) => ({ ...input, id }))
    const hash = fingerprint({ version: 1, model: DELIVERY_ROUTING_MODEL, addresses })
    const apply = (result: BatchResult): RiderSheet => {
      const checked = batchSchema.parse(result)
      if (checked.routes.length !== addresses.length || new Set(checked.routes.map(route => route.id)).size !== addresses.length || checked.routes.some(route => !addresses[route.id])) throw new Error('Invalid cached routing coverage')
      const routes = new Map(checked.routes.map(({ id, ...route }) => [sorted[id]![0], validateRouting(addresses[id]!, route)]))
      const areas = sheet.areas.map(area => ({ ...area, stops: area.stops.map(stop => ({ ...stop, deliveryRouting: hasConfirmedPlace(stop) ? undefined : routes.get(fingerprint(routingInput(stop))) })) }))
      const review = areas.flatMap(area => area.stops).filter(stop => !hasConfirmedPlace(stop) && (!stop.deliveryRouting || stop.deliveryRouting.needsReview)).length
      return { ...sheet, areas, routingStatus: review ? 'partial' : 'ready', warnings: review ? [...sheet.warnings, { code: 'ADDRESS_GROUPING_REVIEW', message: `${review} delivery addresses need clarification. Their original addresses and quantities remain on the sheet; uncertain matches have not been combined.` }] : sheet.warnings }
    }
    try {
      const cached = await cache.get(hash)
      if (cached) return apply(cached)
      let job = jobs.get(hash)
      if (job?.result) return apply(job.result)
      if (job?.failed) return { ...sheet, routingStatus: 'unavailable', warnings: [...sheet.warnings, { code: 'ADDRESS_GROUPING_UNAVAILABLE', message: 'Automatic address grouping could not finish. Original delivery addresses and quantities are shown; no uncertain AI matches were applied.' }] }
      if (!job) {
        for (const [key, entry] of jobs) if (Date.now() - entry.at > 86_400_000) jobs.delete(key)
        if (jobs.size >= 100) throw new Error('Routing queue full')
        // Install the shared job before any await, so simultaneous refreshes cannot consume two runs.
        job = { promise: Promise.resolve(), at: Date.now() }
        jobs.set(hash, job)
        const current = job
        current.promise = (async () => {
          try {
            if (!await cache.reserve(indiaClock(now()).date)) throw new Error('Daily grouping budget reached')
            const routes: BatchResult['routes'] = []
            // One PIN per request. Grouping is never allowed to cross a postal area.
            const pins = [...new Set(addresses.map(address => address.pinCode))]
            for (const pin of pins) {
              const pinRows = addresses.filter(address => address.pinCode === pin)
              for (let offset = 0; offset < pinRows.length; offset += 20) {
                const batch = pinRows.slice(offset, offset + 20)
                const response = await provider(batch as Array<RoutingAddress & { id: number }>)
                routes.push(...response.routes)
              }
            }
            const result = batchSchema.parse({ routes })
            apply(result) // validate every cached assignment before persisting it
            await cache.put(hash, result)
            current.result = result
          } catch { current.failed = true }
        })()
      }
      return { ...sheet, routingStatus: 'processing', warnings: [...sheet.warnings, { code: 'ADDRESS_GROUPING_PROCESSING', message: 'Organising delivery addresses. The sheet will refresh automatically; order quantities are unchanged.' }] }
    } catch {
      return { ...sheet, routingStatus: 'unavailable', warnings: [...sheet.warnings, { code: 'ADDRESS_GROUPING_UNAVAILABLE', message: 'Automatic address grouping is unavailable. Original addresses are shown; all delivery quantities are preserved.' }] }
    }
  }
}
