import { describe, expect, it, vi } from 'vitest'
import { createGeoapifyDirectory, type DirectoryCache } from '../src/modules/delivery-places/external-directory.js'
const query = { pinCode: '382007', kind: 'society' as const, search: 'Shree' }
const bbox = { lon1: 72.60, lat1: 23.16, lon2: 72.69, lat2: 23.28 }
function setup(items: unknown[] = []) {
  const values = new Map<string, unknown>()
  const cache: DirectoryCache = { get: vi.fn(async key => values.get(key) ?? null), put: vi.fn(async (key, value) => { values.set(key, value) }), reserve: vi.fn(async () => true) }
  const fetcher = vi.fn(async (url: unknown) => new Response(JSON.stringify({ results: String(url).includes('/search?') ? [{ postcode: '382007', result_type: 'postcode', bbox }] : items })))
  return { cache, fetcher, search: createGeoapifyDirectory({ apiKey: 'PRIVATE_TEST_KEY', cache, fetcher: fetcher as typeof fetch }) }
}
describe('free external delivery directory', () => {
  it('returns only matching-PIN named properties, deduplicates names and excludes house-number results', async () => {
    const { search, fetcher } = setup([
      { name: 'Shreeji Flats', postcode: '382007', city: 'Gandhinagar', result_type: 'building', place_id: 'one' },
      { name: 'Shreeji Flats', postcode: '382007', result_type: 'building', place_id: 'two' },
      { name: 'Shreeji Flats', postcode: '382016', result_type: 'building' },
      { name: 'No postal evidence', result_type: 'building' },
      { name: 'Private house', postcode: '382007', result_type: 'building', housenumber: '101' },
    ])
    const result = await search(query)
    expect(result.status).toBe('ready'); expect(result.places).toHaveLength(1)
    expect(result.places[0]).toMatchObject({ name: 'Shreeji Flats', pinCode: '382007', source: 'geoapify', kind: 'society' })
    expect(JSON.stringify(result)).not.toContain('PRIVATE_TEST_KEY')
    const request = new URL(String(fetcher.mock.calls[1]?.[0]))
    expect(request.searchParams.get('text')).toBe('Shree'); expect(request.searchParams.get('filter')).toBe('rect:72.6,23.16,72.69,23.28')
  })
  it('reuses both durable PIN and query caches rather than charging for repeat searches', async () => {
    const { search, fetcher } = setup([{ name: 'Shreeji', postcode: '382007', result_type: 'building' }])
    await search(query); await search(query)
    expect(fetcher).toHaveBeenCalledTimes(2)
    await search({ ...query, search: 'Shreej' }); expect(fetcher).toHaveBeenCalledTimes(3)
  })
  it('stops external calls when the hard free quota or per-second limit is reached', async () => {
    const { search, fetcher, cache } = setup(); vi.mocked(cache.reserve).mockResolvedValue(false)
    expect(await search(query)).toEqual({ places: [], status: 'limited' }); expect(fetcher).not.toHaveBeenCalled()
  })
  it('never sends an email address, phone number or one-character prefix to the provider', async () => {
    const { search, fetcher } = setup()
    for (const keyword of ['S', '9824612345', 'Call +919824612345', 'person@example.test']) expect((await search({ ...query, search: keyword })).places).toEqual([])
    expect(fetcher).not.toHaveBeenCalled()
  })
  it('fails safely on a missing migration, upstream errors, invalid replies and missing postal geometry', async () => {
    for (const failure of ['database', 'upstream', 'shape', 'pin']) {
      const { search, fetcher, cache } = setup()
      if (failure === 'database') vi.mocked(cache.get).mockRejectedValue(new Error('private database failure'))
      if (failure === 'upstream') fetcher.mockImplementation(async () => new Response('{}', { status: 500 }))
      if (failure === 'shape') fetcher.mockImplementation(async () => new Response('{"results":"bad"}'))
      if (failure === 'pin') fetcher.mockImplementation(async () => new Response('{"results":[]}'))
      expect(await search(query)).toEqual({ places: [], status: 'unavailable' })
    }
  })
})
