import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { PlaceSearch } from './schema.js'

export type DirectorySuggestion = { id: string; name: string; locality: string; pinCode: string; kind: PlaceSearch['kind']; status: 'approved'; source: 'geoapify' }
export type DirectoryResult = { places: DirectorySuggestion[]; status: 'ready' | 'unavailable' | 'limited' }
export interface DirectoryCache {
  get(key: string): Promise<unknown | null>
  put(key: string, value: unknown): Promise<void>
  reserve(date: string): Promise<boolean>
}
const box = z.object({ lon1: z.number().min(-180).max(180), lat1: z.number().min(-90).max(90), lon2: z.number().min(-180).max(180), lat2: z.number().min(-90).max(90) }).refine(b => b.lon1 < b.lon2 && b.lat1 < b.lat2)
const row = z.object({ place_id: z.string().max(1000).optional(), name: z.string().max(300).optional(), address_line1: z.string().max(300).optional(), postcode: z.string().max(20).optional(), city: z.string().max(150).optional(), suburb: z.string().max(150).optional(), district: z.string().max(150).optional(), housenumber: z.string().optional(), result_type: z.string().optional(), bbox: z.unknown().optional() })
const responseSchema = z.object({ results: z.array(row).max(20) })
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const suggestionSchema = z.array(z.object({ id: z.string(), name: z.string().min(2).max(150), locality: z.string().max(150), pinCode: z.string().regex(/^[1-9]\d{5}$/), kind: z.enum(['society', 'locality']), status: z.literal('approved'), source: z.literal('geoapify') })).max(10)

/** Only the place keyword and PIN reach Geoapify. Customer records and house addresses are never loaded here. */
export function createGeoapifyDirectory({ apiKey, cache, fetcher = fetch, now = () => new Date() }: { apiKey: string; cache: DirectoryCache; fetcher?: typeof fetch; now?: () => Date }) {
  const request = async (endpoint: 'search' | 'autocomplete', params: Record<string, string>, signal: AbortSignal) => {
    if (!await cache.reserve(now().toISOString().slice(0, 10))) throw new Error('DIRECTORY_LIMIT')
    const url = new URL('https://api.geoapify.com/v1/geocode/' + endpoint)
    for (const [key, value] of Object.entries({ ...params, format: 'json', apiKey })) url.searchParams.set(key, value)
    const response = await fetcher(url, { signal })
    if (!response.ok) throw new Error(response.status === 429 ? 'DIRECTORY_LIMIT' : 'DIRECTORY_UNAVAILABLE')
    const reader = response.body?.getReader()
    if (!reader) throw new Error('DIRECTORY_UNAVAILABLE')
    let size = 0; let body = ''; const decoder = new TextDecoder()
    try {
      while (true) {
        const chunk = await reader.read(); if (chunk.done) break
        size += chunk.value.byteLength
        if (size > 100_000) throw new Error('DIRECTORY_UNAVAILABLE')
        body += decoder.decode(chunk.value, { stream: true })
      }
      body += decoder.decode()
    } finally { await reader.cancel().catch(() => undefined) }
    return responseSchema.parse(JSON.parse(body)).results
  }
  return async (query: PlaceSearch): Promise<DirectoryResult> => {
    const keyword = query.search.normalize('NFC').trim()
    if (keyword.length < 2 || /@|(?:\+?91[ -]?)?[6-9]\d{9}/.test(keyword)) return { places: [], status: 'ready' }
    const signal = AbortSignal.timeout(8000)
    const key = hash(['geoapify-v1', query.pinCode, query.kind, keyword.toLocaleLowerCase('en-IN')])
    try {
      const cached = suggestionSchema.safeParse(await cache.get(key))
      if (cached.success) return { places: cached.data, status: 'ready' }
      const pinKey = hash(['geoapify-pin-v1', query.pinCode])
      let bounds = box.safeParse(await cache.get(pinKey))
      if (!bounds.success) {
        const pins = await request('search', { text: query.pinCode + ', India', type: 'postcode', filter: 'countrycode:in', limit: '3' }, signal)
        const pin = pins.find(pin => pin.postcode === query.pinCode && pin.result_type === 'postcode' && pin.bbox)
        bounds = box.safeParse(pin?.bbox)
        if (!bounds.success) return { places: [], status: 'unavailable' }
        await cache.put(pinKey, bounds.data)
      }
      const b = bounds.data
      const rows = await request('autocomplete', { text: keyword, filter: `rect:${b.lon1},${b.lat1},${b.lon2},${b.lat2}`, limit: '10' }, signal)
      const seen = new Set<string>()
      const places: DirectorySuggestion[] = []
      for (const item of rows) {
        // A rectangle alone does not prove postal membership. Never attach a missing or conflicting provider PIN.
        if (item.postcode !== query.pinCode || item.housenumber) continue
        if (!['amenity', 'building', ...(query.kind === 'locality' ? ['street', 'suburb', 'district', 'city'] : [])].includes(item.result_type ?? '')) continue
        const name = (item.name || item.address_line1 || '').trim()
        if (name.length < 2 || name.length > 150) continue
        const canonical = name.toLocaleLowerCase('en-IN')
        if (seen.has(canonical)) continue
        seen.add(canonical)
        places.push({ id: 'geoapify:' + hash([item.place_id ?? name, query.pinCode, query.kind]), name, locality: (item.suburb || item.district || item.city || '').slice(0, 150), pinCode: query.pinCode, kind: query.kind, status: 'approved', source: 'geoapify' })
      }
      await cache.put(key, places)
      return { places, status: 'ready' }
    } catch (error) {
      return { places: [], status: error instanceof Error && error.message === 'DIRECTORY_LIMIT' ? 'limited' : 'unavailable' }
    }
  }
}
export type ExternalDirectory = ReturnType<typeof createGeoapifyDirectory>
