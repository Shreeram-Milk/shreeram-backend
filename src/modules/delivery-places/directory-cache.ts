import type { Database } from '../../db/pool.js'
import type { DirectoryCache } from './external-directory.js'

/** Durable shared cache and a quota below the 3,000-credit free allowance; no paid fallback. */
export function createDirectoryCache(database: Database): DirectoryCache {
  return {
    async get(key) {
      const { rows } = await database.query<{ result: unknown }>('select result from delivery_place_search_cache where input_hash=$1 and expires_at>now()', [key])
      return rows[0]?.result ?? null
    },
    async put(key, value) {
      await database.query(`insert into delivery_place_search_cache(input_hash,result,expires_at) values($1,$2::jsonb,now()+interval '7 days')
        on conflict(input_hash) do update set result=excluded.result,expires_at=excluded.expires_at`, [key, JSON.stringify(value)])
    },
    async reserve(date) {
      const { rows } = await database.query<{requests: number}>(`insert into delivery_place_search_usage(day,requests,second_bucket,second_requests) values($1,1,date_trunc('second',statement_timestamp()),1)
        on conflict(day) do update set requests=delivery_place_search_usage.requests+1,
          second_bucket=date_trunc('second',statement_timestamp()),
          second_requests=case when delivery_place_search_usage.second_bucket=date_trunc('second',statement_timestamp()) then delivery_place_search_usage.second_requests+1 else 1 end
        where delivery_place_search_usage.requests<2500 and (delivery_place_search_usage.second_bucket<>date_trunc('second',statement_timestamp()) or delivery_place_search_usage.second_requests<4)
        returning requests`, [date])
      if (Number(rows[0]?.requests) === 1) await Promise.all([
        database.query('delete from delivery_place_search_cache where expires_at<now()'),
        database.query("delete from delivery_place_search_usage where day<current_date-31"),
      ])
      return rows.length > 0
    },
  }
}
