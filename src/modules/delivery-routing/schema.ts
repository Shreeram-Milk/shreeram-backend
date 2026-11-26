import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { RiderStop } from '../production-planning/rider-sheet.js'

const label = z.string().trim().max(150)
export const routingSchema = z.object({
  kind: z.enum(['society', 'independent', 'unknown']),
  locality: label, place: label, lane: label,
  building: label, towerWing: label, floor: label,
  certainty: z.enum(['clear', 'uncertain']),
}).strict()
export type Routing = z.infer<typeof routingSchema>
export type DeliveryRouting = Routing & { groupKey: string; source: 'ai'; needsReview: boolean }
export const batchSchema = z.object({ routes: z.array(z.object({ id: z.number().int().min(0).max(9999), ...routingSchema.shape }).strict()).max(2000) }).strict()
export type BatchResult = z.infer<typeof batchSchema>
export type RoutingAddress = ReturnType<typeof routingInput>
export const fingerprint = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const written = (value: string): string => value.normalize('NFKC').replace(/[૦-૯]/g, digit => String(digit.charCodeAt(0) - 0x0ae6)).replace(/[०-९]/g, digit => String(digit.charCodeAt(0) - 0x0966)).trim().toLowerCase().replace(/\s+/g, ' ')
const operationalText = (text: string) => text.replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email omitted]').replace(/(?<!\d)(?:\+?91[ -]?)?[6-9]\d{9}(?!\d)/g, '[phone omitted]')
export function routingInput(stop: RiderStop) {
  return {
    pinCode: stop.pinCode, city: stop.city,
    line1: operationalText(stop.addressLine1), line2: operationalText(stop.addressLine2), landmark: operationalText(stop.landmark),
    addressKind: stop.addressKind ?? 'unspecified', placeName: operationalText(stop.deliveryPlaceName ?? ''),
    locality: operationalText(stop.locality ?? ''), details: stop.deliveryDetails ?? {},
  }
}
const sectors = (text: string) => [...written(text).matchAll(/(?:sector|sec\.?|સેક્ટર)\s*[-:]?\s*(\d+)\b/gu)].map(match => String(Number(match[1])))
const sectorsOf = (input: RoutingAddress) => [...new Set(sectors([input.locality,input.line1,input.line2,input.placeName].join(' ')))]
const phases = (text: string) => [...written(text).matchAll(/(?:phase|ph\.?|ફેઝ)\s*[-:]?\s*(\d+)/gu)].map(match => String(Number(match[1])))

/** A model's certainty never overrides explicit PIN, sector, tower or floor information. */
export function validateRouting(input: RoutingAddress, raw: Routing): DeliveryRouting {
  const route = routingSchema.parse(raw)
  let needsReview = route.certainty !== 'clear' || route.kind === 'unknown' || !route.locality
  const sourceSectors = sectorsOf(input)
  const proposedSectors = [...new Set(sectors([route.locality, route.place, route.lane].join(' ')))]
  if (sourceSectors.length > 1 || (sourceSectors.length === 1 && (proposedSectors.length !== 1 || proposedSectors[0] !== sourceSectors[0]))) needsReview = true
  if (input.addressKind !== 'unspecified' && route.kind !== input.addressKind) needsReview = true
  const sourcePhases = [...new Set(phases(input.placeName+' '+input.line1+' '+input.line2))]
  if (sourcePhases.length && JSON.stringify(sourcePhases) !== JSON.stringify([...new Set(phases(route.place))])) needsReview = true
  const propertyFamily = (name: string) => /\b(?:villas?|vila|bungalow)\b|વિલા|બંગલો/u.test(written(name)) ? 'villa'
    : /\b(?:heights|hights)\b|હાઇટ્સ|હાઈટ્સ/u.test(written(name)) ? 'heights'
      : /\b(?:residency|residncy)\b|રેસિડેન્સી/u.test(written(name)) ? 'residency' : ''
  const family = propertyFamily(input.placeName)
  if (route.kind === 'society' && family && family !== propertyFamily(route.place)) needsReview = true
  // Explicit wing letters in legacy free text are facts, not inferred from flat numbers.
  const wingLetters: Record<string, string> = { 'એ': 'A', 'બી': 'B', 'સી': 'C', 'ડી': 'D', 'ઈ': 'E', 'એફ': 'F' }
  const text = written(input.line1 + ' ' + input.line2)
  const before = [...text.matchAll(/(?:^|[\s,])([a-z]|એ|બી|સી|ડી|ઈ|એફ)\s*[-:]?\s*(?:wing|tower|block|વિંગ|ટાવર|બ્લોક)(?=$|[\s,])/gu)]
  const after = [...text.matchAll(/(?:wing|tower|block|વિંગ|ટાવર|બ્લોક)\s*[-:]?\s*([a-z]|એ|બી|સી|ડી|ઈ|એફ)(?=$|[\s,])/gu)]
  const explicitWings = [...new Set([...before, ...after].map(match => wingLetters[match[1]!] ?? match[1]!.toUpperCase()))]
  if (!input.details.towerWing) {
    if (explicitWings.length === 1) {
      if (route.towerWing && written(route.towerWing) !== written(explicitWings[0]!)) needsReview = true
      route.towerWing = explicitWings[0]!
    } else {
      if (explicitWings.length > 1) needsReview = true
      route.towerWing = ''
    }
  }
  for (const field of ['towerWing', 'floor'] as const) {
    const known = input.details[field]?.trim()
    if (known && written(known) !== written(route[field])) needsReview = true
    if (known) route[field] = known
  }
  if (!input.details.floor && route.floor && !/floor|flor|માળ|ground|ભોંય|basement/iu.test(input.line1+' '+input.line2)) route.floor = ''
  // A generic landmark alone does not identify a society or lane. Unnamed independent houses
  // may share a locality section, but never acquire an invented lane/building.
  if (route.kind === 'society' && !route.place) needsReview = true
  const knownLane = input.details.lane?.trim()
  if (knownLane) {
    const sourceNumbers = written(knownLane).match(/\d+/g) ?? []
    const proposedNumbers = written(route.lane).match(/\d+/g) ?? []
    if (JSON.stringify(sourceNumbers) !== JSON.stringify(proposedNumbers)) needsReview = true
  }
  if (route.kind === 'independent' && !knownLane && route.lane && !written(input.line1+' '+input.line2+' '+input.landmark).includes(written(route.lane))) {
    // Gujarati/English transliteration can be legitimate, but an unsupported lane must be reviewed.
    const sourceDigits = [...written(input.line1+' '+input.line2+' '+input.landmark).matchAll(/(?:lane|gali|ગલી)\s*(\d+)/gu)].map(match => match[1])
    const laneDigits = written(route.lane).match(/\d+/g) ?? []
    if (!laneDigits.length || !laneDigits.every(digit => sourceDigits.includes(digit))) needsReview = true
  }
  const locality = sourceSectors.length === 1 ? `sector ${sourceSectors[0]}` : written(route.locality)
  if (route.kind === 'independent') route.place = ''
  const groupKey = needsReview ? 'unresolved:'+fingerprint(input) : 'ai:'+fingerprint([input.pinCode, route.kind, locality, written(route.place)])
  return { ...route, groupKey, source: 'ai', needsReview }
}
