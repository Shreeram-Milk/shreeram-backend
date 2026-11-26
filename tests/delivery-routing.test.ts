import { describe, expect, it, vi } from 'vitest'
import { loadEnv } from '../src/config/env.js'
import { createDeliveryRouting } from '../src/modules/delivery-routing/service.js'
import { createRoutingProvider } from '../src/modules/delivery-routing/provider.js'
import { validateRouting, routingInput, type BatchResult, type Routing } from '../src/modules/delivery-routing/schema.js'
import type { RiderSheet, RiderStop } from '../src/modules/production-planning/rider-sheet.js'

const route: Routing = { kind: 'society', locality: 'Sector 7', place: 'Shreeji Heights', lane: '', building: 'Heights', towerWing: 'A', floor: '1', certainty: 'clear' }
const stop = (id: string, pinCode='382007'): RiderStop => ({ orderId: id, orderIds:[id], orderNumber:id,recipientName:'PRIVATE NAME',recipientPhone:'PRIVATE PHONE',addressLine1:'A wing, floor 1, flat 101, Shreeji Heights, Sector 7',addressLine2:'',landmark:'',city:'Gandhinagar',pinCode,doorstepNote:'',kind:'one_time',items:[{productId:'milk',variantId:'1L',productName:'Milk',variantName:'1L',quantity:1}],addressKind:'society',locality:'Sector 7',deliveryPlaceName:'Shreeji Heights',deliveryDetails:{towerWing:'A',floor:'1',unit:'101'},deliveryDetailsConfirmed:true })
const sheet = (stops=[stop('1')]): RiderSheet => ({ date:'2026-11-25',slot:{slotId:'slot',name:'Night',startTime:'17:00',endTime:'20:30'},status:'open',closesAt:null,areas:[{pinCode:'382007',city:'Gandhinagar',stops,load:stops.flatMap(s=>s.items)}],load:stops.flatMap(s=>s.items),stopCount:stops.length,truncated:false,warnings:[] })
function setup() {
  const data = new Map<string,BatchResult>()
  const cache = {get:vi.fn(async(hash:string)=>data.get(hash)??null),put:vi.fn(async(hash:string,value:BatchResult)=>{data.set(hash,value)}),reserve:vi.fn(async(_date:string)=>true)}
  const provider=vi.fn(async(addresses:ReturnType<typeof routingInput>[] & {id?:number}[])=>({routes:addresses.map((_,id)=>({id,...route}))}))
  const organise=createDeliveryRouting({cache,provider,now:()=>new Date('2026-11-25T03:00:00Z')})
  return {cache,provider,organise}
}
describe('automatic delivery routing guards',()=>{
  it('does not spend AI quota on a customer-confirmed saved place',async()=>{
    const {cache,provider,organise}=setup()
    const input=sheet([{...stop('confirmed'),deliveryPlaceId:'saved-place',deliveryPlaceStatus:'approved'}])
    const result=await organise(input)
    expect(result.routingStatus).toBe('ready')
    expect(result.areas).toEqual(input.areas)
    expect(cache.reserve).not.toHaveBeenCalled()
    expect(provider).not.toHaveBeenCalled()
  })
  it('interprets only unresolved addresses in a mixed sheet and preserves every product line',async()=>{
    const {cache,provider,organise}=setup()
    const saved={...stop('confirmed'),deliveryPlaceId:'saved-place',deliveryPlaceStatus:'approved' as const}
    const unresolved={...stop('legacy'),deliveryDetailsConfirmed:false,items:[...stop('legacy').items,{productId:'curd',variantId:'500g',productName:'Curd',variantName:'500 g',quantity:2}]}
    const input=sheet([saved,unresolved])
    await organise(input)
    await vi.waitFor(()=>expect(cache.put).toHaveBeenCalledTimes(1))
    const result=await organise(input)
    expect(provider.mock.calls[0]?.[0]).toHaveLength(1)
    expect(result.areas[0]?.stops.map(row=>row.items)).toEqual(input.areas[0]?.stops.map(row=>row.items))
    expect(result.areas[0]?.stops[0]?.deliveryRouting).toBeUndefined()
    expect(result.routingStatus).toBe('ready')
  })
  it('still checks a newly saved pending place even after customer confirmation',async()=>{
    const {cache,provider,organise}=setup()
    await organise(sheet([{...stop('pending'),deliveryPlaceId:'pending-place',deliveryPlaceStatus:'pending'}]))
    await vi.waitFor(()=>expect(cache.put).toHaveBeenCalledTimes(1))
    expect(provider).toHaveBeenCalledTimes(1)
  })
  it('is off by default; enabling requires Cloudflare settings',()=>{
    expect(loadEnv({}).DELIVERY_AI_CLUSTERING_ENABLED).toBe(false)
    expect(()=>loadEnv({DELIVERY_AI_CLUSTERING_ENABLED:'true'})).toThrow(/CLOUDFLARE_ACCOUNT_ID/)
  })
  it('rejects cross-sector, conflicting-sector, changed tower, phase and property-family suggestions',()=>{
    const source=routingInput(stop('1'))
    expect(validateRouting(source,{...route,locality:'Sector 8'}).needsReview).toBe(true)
    expect(validateRouting({...source,line2:'Sector 8'},route).needsReview).toBe(true)
    expect(validateRouting(source,{...route,towerWing:'B'}).needsReview).toBe(true)
    expect(validateRouting({...source,placeName:'Shreeji Heights Phase 2'},route).needsReview).toBe(true)
    expect(validateRouting({...source,placeName:'Sunrise Villas'},{...route,place:'Sunrise Heights'}).needsReview).toBe(true)
  })
  it('never equates different PINs, independent-house kinds or numbered lanes',()=>{
    const source=routingInput(stop('1'))
    expect(validateRouting(source,route).groupKey).not.toBe(validateRouting({...source,pinCode:'382016'},route).groupKey)
    const house={...source,addressKind:'independent' as const,details:{lane:'ગલી ૧'},line1:'Sector 7, ગલી ૧, ઘર 7'}
    expect(validateRouting(house,{...route,kind:'independent',place:'',lane:'Lane 2'}).needsReview).toBe(true)
    expect(validateRouting(house,{...route,kind:'independent',place:'',lane:'Lane 1'}).needsReview).toBe(false)
  })
  it('does not infer floor from flat 101 or an invented lane from the sector number',()=>{
    const source={...routingInput(stop('1')),details:{unit:'101'},line1:'Flat 101, Shreeji Heights, Sector 7'}
    expect(validateRouting(source,route).floor).toBe('')
    const house={...source,addressKind:'independent' as const,line1:'Blue gate behind temple, Sector 7',details:{}}
    expect(validateRouting(house,{...route,kind:'independent',place:'',lane:'Lane 7'}).needsReview).toBe(true)
  })
  it('keeps unknown addresses separate and never treats a model confidence as customer confirmation',()=>{
    const source=routingInput(stop('1'))
    const answer=validateRouting(source,{...route,certainty:'uncertain'})
    expect(answer.needsReview).toBe(true)
    expect(answer.groupKey).toMatch(/^unresolved:/)
    expect(answer).not.toHaveProperty('deliveryDetailsConfirmed')
  })
  it('starts in background, shares concurrent work and uses a durable cache on subsequent downloads',async()=>{
    const {cache,provider,organise}=setup();const input=sheet();const before=JSON.stringify(input)
    expect((await organise(input)).routingStatus).toBe('processing')
    await organise(input)
    await vi.waitFor(()=>expect(cache.put).toHaveBeenCalledTimes(1))
    const result=await organise(input)
    expect(result.routingStatus).toBe('ready');expect(provider).toHaveBeenCalledTimes(1);expect(cache.reserve).toHaveBeenCalledTimes(1)
    expect(result.areas[0]!.stops[0]!.deliveryRouting?.place).toBe('Shreeji Heights')
    expect(result.load).toEqual(input.load);expect(result.stopCount).toBe(input.stopCount);expect(result.areas[0]!.stops[0]!.orderIds).toEqual(['1'])
    expect(JSON.stringify(input)).toBe(before)
    expect(JSON.stringify(provider.mock.calls)).not.toContain('PRIVATE')
  })
  it('uses the same grouping cache when quantities or recipient names change; address changes invalidate it',async()=>{
    const {cache,provider,organise}=setup();const input=sheet()
    await organise(input);await vi.waitFor(()=>expect(cache.put).toHaveBeenCalledTimes(1))
    const changed=sheet([{...stop('2'),recipientName:'Another person',items:[{...stop('2').items[0]!,quantity:5}]}])
    expect((await organise(changed)).routingStatus).toBe('ready');expect(provider).toHaveBeenCalledTimes(1)
    await organise(sheet([{...stop('3'),addressLine1:'A wing floor 1 flat 102, Shreeji Heights, Sector 7'}]))
    await vi.waitFor(()=>expect(provider).toHaveBeenCalledTimes(2))
  })
  it('fails back with every original address and quantity if the daily budget is exhausted',async()=>{
    const {cache,provider,organise}=setup();cache.reserve.mockResolvedValue(false)
    const input=sheet();await organise(input);await vi.waitFor(()=>expect(cache.reserve).toHaveBeenCalledTimes(1))
    const result=await organise(input)
    expect(result.routingStatus).toBe('unavailable');expect(provider).not.toHaveBeenCalled();expect(result.areas).toEqual(input.areas);expect(result.load).toEqual(input.load)
  })
  it('fails back on provider failure, invalid ids or a missing cache table without returning partial fabricated assignments',async()=>{
    for(const failure of ['provider','ids','database']){
      const {cache,provider,organise}=setup()
      if(failure==='provider')provider.mockRejectedValue(new Error('PRIVATE upstream details'))
      if(failure==='ids')provider.mockResolvedValue({routes:[{id:99,...route}]})
      if(failure==='database')cache.get.mockRejectedValue(new Error('relation missing'))
      const input=sheet();await organise(input)
      if(failure!=='database') await vi.waitFor(()=>expect(provider).toHaveBeenCalled())
      const result=await organise(input)
      expect(result.routingStatus).toBe('unavailable');expect(result.areas).toEqual(input.areas);expect(JSON.stringify(result)).not.toContain('PRIVATE upstream')
    }
  })
  it('accepts no provider answer that omits or duplicates an input id',async()=>{
    const source={...routingInput(stop('1')),id:0}
    for(const routes of [[],[{id:0,...route},{id:0,...route}],[{id:4,...route}]]){
      const fetcher=vi.fn(async()=>new Response(JSON.stringify({success:true,result:{choices:[{message:{content:JSON.stringify({routes})}}]}})))
      const call=createRoutingProvider({accountId:'a'.repeat(32),token:'TEST',fetcher:fetcher as typeof fetch})
      await expect(call([source])).rejects.toThrow()
    }
  })
})


it('keeps explicit Gujarati wing letters, does not infer a wing from B201, and excludes embedded contact details', () => {
  const source = routingInput({ ...stop('1'), addressLine1: 'બી વિંગ, બીજો માળ, ફ્લેટ 201, Shreeji Heights Sector 7', deliveryDetails: {} })
  expect(validateRouting(source, { ...route, towerWing: '' }).towerWing).toBe('B')
  expect(validateRouting({ ...source, line1: 'B201, second floor, Shreeji Heights Sector 7' }, { ...route, towerWing: 'B' }).towerWing).toBe('')
  const contact = routingInput({ ...stop('1'), addressLine1: 'Call 9824612345 near temple; write person@example.test' })
  expect(contact.line1).not.toContain('9824612345'); expect(contact.line1).not.toContain('person@example.test')
})
