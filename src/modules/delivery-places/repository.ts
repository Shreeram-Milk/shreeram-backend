import type { PoolClient } from 'pg'
import type { Database } from '../../db/pool.js'
import { withTransaction } from '../../db/transaction.js'
import { likePattern } from '../master-data/shared.js'
import { AppError } from '../../http/errors.js'
import { normalizePlaceName, type AddressGrouping, type PlaceList, type PlaceSearch, type PlaceUpdate } from './schema.js'
export type DeliveryPlace = {
  id: string
  name: string
  locality: string
  pinCode: string
  kind: 'society' | 'locality'
  status: 'pending' | 'approved' | 'merged'
  mergedIntoId: string | null
  createdAt: string
  updatedAt: string
}
const columns = 'p.id, p.name, p.locality, p.pin_code, p.kind, p.status, p.merged_into_id, p.created_at, p.updated_at'
type Row = Record<string, unknown>
const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : String(v))
const map = (r: Row): DeliveryPlace => ({
  id: String(r.id),
  name: String(r.name),
  locality: String(r.locality),
  pinCode: String(r.pin_code),
  kind: r.kind as DeliveryPlace['kind'],
  status: r.status as DeliveryPlace['status'],
  mergedIntoId: r.merged_into_id ? String(r.merged_into_id) : null,
  createdAt: iso(r.created_at),
  updatedAt: iso(r.updated_at),
})
const notFound = () => new AppError(404, 'DELIVERY_PLACE_NOT_FOUND', 'That society or locality is not available. Search again.')
const lock = (client: Pick<PoolClient, 'query'>) => client.query("select pg_advisory_xact_lock(hashtext('delivery-place-directory'))")
/** Runs in the address transaction. No outside service, and no fuzzy automatic merge. */
export async function resolveAddressGrouping(
  client: Pick<PoolClient, 'query'>,
  customerId: string,
  input: AddressGrouping & { pinCode: string },
): Promise<Required<AddressGrouping>> {
  const addressKind = input.addressKind ?? 'unspecified'
  const locality = input.locality ?? ''
  if (addressKind === 'unspecified') return { addressKind, locality, deliveryPlaceId: null, deliveryPlaceName: '' }
  const kind = addressKind === 'society' ? 'society' : 'locality'
  const name = (input.deliveryPlaceName || (kind === 'locality' ? locality : '')).trim()
  if (!input.deliveryPlaceId && !name) {
    if (kind === 'society') throw new AppError(400, 'DELIVERY_PLACE_REQUIRED', 'Choose or enter your society name.')
    return { addressKind, locality, deliveryPlaceId: null, deliveryPlaceName: '' }
  }
  await lock(client)
  let found: Row | undefined
  if (input.deliveryPlaceId) {
    const result = await client.query<Row>(
      `select ${columns} from delivery_places original join delivery_places p on p.id=coalesce(original.merged_into_id,original.id) where original.id=$1 and p.pin_code=$2 and p.kind=$3 and (p.status='approved' or p.submitted_by=$4 or exists(select 1 from customer_addresses ca where ca.customer_id=$4 and ca.delivery_place_id=original.id and ca.removed_at is null))`,
      [input.deliveryPlaceId, input.pinCode, kind, customerId],
    )
    found = result.rows[0]
    if (!found) throw notFound()
  } else {
    const key = normalizePlaceName(name)
    if (key.length < 2 || key.length > 150 || normalizePlaceName(locality).length > 150)
      throw new AppError(400, 'INVALID_DELIVERY_PLACE', 'Enter a clearer society or locality name.')
    const result = await client.query<Row>(
      `select ${columns} from delivery_place_aliases a join delivery_places p on p.id=a.place_id where a.pin_code=$1 and a.kind=$2 and a.normalized_name=$3 and a.normalized_locality=$4`,
      [input.pinCode, kind, key, normalizePlaceName(locality)],
    )
    found = result.rows[0]
    if (!found) {
      const created = await client.query<Row>(
        `insert into delivery_places as p(name,locality,pin_code,kind,submitted_by) values($1,$2,$3,$4,$5) returning ${columns}`,
        [name, locality, input.pinCode, kind, customerId],
      )
      found = created.rows[0]
      if (!found) throw new Error('Directory insert returned no record')
      await client.query(
        'insert into delivery_place_aliases(pin_code,kind,normalized_name,normalized_locality,place_id) values($1,$2,$3,$4,$5)',
        [input.pinCode, kind, key, normalizePlaceName(locality), found.id],
      )
    }
  }
  return {
    addressKind,
    deliveryPlaceId: String(found.id),
    deliveryPlaceName: String(found.name),
    locality: String(found.locality),
  }
}
export function createDeliveryPlaceRepository(database: Database) {
  return {
    async search(customerId: string, q: PlaceSearch) {
      const result = await database.query<Row>(
        `select ${columns} from delivery_places p where p.pin_code=$1 and p.kind=$2 and (p.status='approved' or (p.status='pending' and p.submitted_by=$3)) and (p.name ilike $4 or p.locality ilike $4 or exists(select 1 from delivery_place_aliases a where a.place_id=p.id and a.normalized_name ilike $4)) order by p.name,p.id limit 20`,
        [q.pinCode, q.kind, customerId, likePattern(q.search)],
      )
      return result.rows.map(map)
    },
    async list(q: PlaceList) {
      const values = [q.pinCode, q.kind, q.status, likePattern(q.search)]
      const where = `where ($1='' or p.pin_code=$1) and ($2='' or p.kind=$2) and ($3='' or p.status=$3) and (p.name ilike $4 or p.locality ilike $4 or exists(select 1 from delivery_place_aliases a where a.place_id=p.id and a.normalized_name ilike $4))`
      const [result, total] = await Promise.all([
        database.query<Row>(`select ${columns} from delivery_places p ${where} order by p.created_at desc,p.id limit $5 offset $6`, [
          ...values,
          q.pageSize,
          (q.page - 1) * q.pageSize,
        ]),
        database.query<Row>(`select count(*)::int as total from delivery_places p ${where}`, values),
      ])
      return { rows: result.rows.map(map), total: Number(total.rows[0]?.total ?? 0) }
    },
    create: (input: PlaceUpdate & { pinCode: string; kind: 'society' | 'locality' }) =>
      withTransaction(database, async (client) => {
        await lock(client)
        const key = normalizePlaceName(input.name),
          area = normalizePlaceName(input.locality)
        if (key.length < 2 || key.length > 150 || area.length > 150)
          throw new AppError(400, 'INVALID_DELIVERY_PLACE', 'Enter a clearer name and locality.')
        const existing = await client.query(
          'select place_id from delivery_place_aliases where pin_code=$1 and kind=$2 and normalized_name=$3 and normalized_locality=$4',
          [input.pinCode, input.kind, key, area],
        )
        if (existing.rowCount)
          throw new AppError(409, 'DELIVERY_PLACE_DUPLICATE', 'That place already exists. Select or review it instead.')
        const result = await client.query<Row>(
          `insert into delivery_places as p(name,locality,pin_code,kind,status) values($1,$2,$3,$4,$5) returning ${columns}`,
          [input.name, input.locality, input.pinCode, input.kind, input.status],
        )
        const row = result.rows[0]!
        await client.query(
          'insert into delivery_place_aliases(pin_code,kind,normalized_name,normalized_locality,place_id) values($1,$2,$3,$4,$5)',
          [input.pinCode, input.kind, key, area, row.id],
        )
        return map(row)
      }),
    assign: (customerId: string, addressId: string, placeId: string | null) =>
      withTransaction(database, async (client) => {
        await client.query('select id from customers where id=$1 for update', [customerId])
        await lock(client)
        const address = await client.query<Row>(
          'select id,pin_code,locality from customer_addresses where customer_id=$1 and id=$2 and removed_at is null for update',
          [customerId, addressId],
        )
        if (!address.rows[0]) throw new AppError(404, 'ADDRESS_NOT_FOUND', 'That customer address was not found.')
        let place: Row | undefined
        if (placeId) {
          const found = await client.query<Row>(
            `select ${columns} from delivery_places original join delivery_places p on p.id=coalesce(original.merged_into_id,original.id) where original.id=$1 and p.pin_code=$2 and p.status in ('pending','approved')`,
            [placeId, address.rows[0].pin_code],
          )
          place = found.rows[0]
          if (!place) throw notFound()
        }
        await client.query(
          'update customer_addresses set delivery_place_id=$3,delivery_place_name=$4,locality=$5,address_kind=$6,delivery_details_confirmed=false,updated_at=now() where customer_id=$1 and id=$2',
          [
            customerId,
            addressId,
            place?.id ?? null,
            place?.name ?? '',
            place?.locality ?? address.rows[0].locality ?? '',
            place ? (place.kind === 'society' ? 'society' : 'independent') : 'unspecified',
          ],
        )
        return {
          id: addressId,
          addressKind: place ? (place.kind === 'society' ? 'society' : 'independent') : 'unspecified',
          deliveryPlaceId: place?.id ?? null,
          deliveryPlaceName: place?.name ?? '',
          locality: place?.locality ?? address.rows[0].locality ?? '',
        }
      }),
    update: (id: string, input: PlaceUpdate) =>
      withTransaction(database, async (client) => {
        await lock(client)
        const current = await client.query<Row>(`select ${columns} from delivery_places p where p.id=$1 for update`, [id])
        const row = current.rows[0]
        if (!row) throw notFound()
        if (row.status === 'merged') throw new AppError(409, 'DELIVERY_PLACE_MERGED', 'Edit the destination society or locality instead.')
        const key = normalizePlaceName(input.name)
        if (key.length < 2 || key.length > 150 || normalizePlaceName(input.locality).length > 150)
          throw new AppError(400, 'INVALID_DELIVERY_PLACE', 'Enter a clearer name.')
        const alias = await client.query<Row>(
          'select place_id from delivery_place_aliases where pin_code=$1 and kind=$2 and normalized_name=$3 and normalized_locality=$4',
          [row.pin_code, row.kind, key, normalizePlaceName(input.locality)],
        )
        if (alias.rows[0] && alias.rows[0].place_id !== id)
          throw new AppError(
            409,
            'DELIVERY_PLACE_DUPLICATE',
            'That name already belongs to another place. Review and merge the duplicates instead.',
          )
        await client.query(
          'insert into delivery_place_aliases(pin_code,kind,normalized_name,normalized_locality,place_id) values($1,$2,$3,$4,$5) on conflict do nothing',
          [row.pin_code, row.kind, key, normalizePlaceName(input.locality), id],
        )
        const result = await client.query<Row>(
          `update delivery_places as p set name=$2,locality=$3,status=$4,updated_at=now() where id=$1 returning ${columns}`,
          [id, input.name, input.locality, input.status],
        )
        return map(result.rows[0]!)
      }),
    merge: (id: string, targetId: string) =>
      withTransaction(database, async (client) => {
        if (id === targetId) throw new AppError(400, 'DELIVERY_PLACE_MERGE_INVALID', 'Choose a different destination.')
        await lock(client)
        const result = await client.query<Row>(
          `select ${columns} from delivery_places p where p.id=any($1::uuid[]) order by p.id for update`,
          [[id, targetId]],
        )
        const source = result.rows.find((r) => r.id === id),
          target = result.rows.find((r) => r.id === targetId)
        if (!source || !target) throw notFound()
        if (
          source.status === 'merged' ||
          target.status !== 'approved' ||
          source.pin_code !== target.pin_code ||
          source.kind !== target.kind
        )
          throw new AppError(409, 'DELIVERY_PLACE_MERGE_INVALID', 'Merge only into an approved place of the same type and PIN code.')
        // Keep address/order snapshots intact; flatten redirects and aliases to a single canonical destination.
        await client.query(
          "update delivery_places set status='merged',merged_into_id=$2,updated_at=now() where id=$1 or merged_into_id=$1",
          [id, targetId],
        )
        await client.query('update delivery_place_aliases set place_id=$2 where place_id=$1', [id, targetId])
        return map(target)
      }),
  }
}
export type DeliveryPlaceRepository = ReturnType<typeof createDeliveryPlaceRepository>
