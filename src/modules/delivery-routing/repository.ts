import type { Database } from '../../db/pool.js'
import { batchSchema, type BatchResult } from './schema.js'
import { DELIVERY_ROUTING_MODEL } from './provider.js'

export interface RoutingCache {
  get(hash: string): Promise<BatchResult | null>
  put(hash: string, result: BatchResult): Promise<void>
  reserve(businessDate: string): Promise<boolean>
}
export function createRoutingCache(database: Database): RoutingCache {
  return {
    async get(hash) {
      const { rows } = await database.query<{ result: unknown }>('select result from delivery_routing_cache where input_hash=$1 and model=$2 and expires_at>now()', [hash, DELIVERY_ROUTING_MODEL])
      return batchSchema.safeParse(rows[0]?.result).data ?? null
    },
    async put(hash, result) {
      await database.query(`insert into delivery_routing_cache(input_hash,model,result,expires_at) values($1,$2,$3::jsonb,now()+interval '30 days')
        on conflict(input_hash) do update set model=excluded.model,result=excluded.result,expires_at=excluded.expires_at,updated_at=now()`, [hash, DELIVERY_ROUTING_MODEL, JSON.stringify(batchSchema.parse(result))])
      await database.query('delete from delivery_routing_cache where expires_at < now()')
      await database.query("delete from delivery_routing_usage where business_date < current_date - 31")
    },
    async reserve(businessDate) {
      const result = await database.query(`insert into delivery_routing_usage(business_date,runs) values($1,1)
        on conflict(business_date) do update set runs=delivery_routing_usage.runs+1,updated_at=now()
        where delivery_routing_usage.runs<2 returning runs`, [businessDate])
      return result.rows.length > 0
    },
  }
}
