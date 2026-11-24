import { createHash } from 'node:crypto'
import { Router } from 'express'
import { z } from 'zod'
import type { Database } from '../../db/pool.js'
import { AppError } from '../../http/errors.js'
import { createRateLimiter } from '../../http/rate-limit.js'
import { validate } from '../../http/validate.js'
import { requireCustomer } from '../customer-auth/routes.js'
import type { CustomerAuthService } from '../customer-auth/service.js'
import type { CustomerAddressRepository } from '../customer-addresses/repository.js'
import { ADDRESS_AI_MODEL, providerInput, suggestionSchema, type AddressSuggestion, type AddressText } from './provider.js'

export function createAddressRefinementRouter({ auth, addresses, database, provider }: {
  auth: CustomerAuthService; addresses: CustomerAddressRepository; database: Database
  provider?: (address: AddressText) => Promise<AddressSuggestion>
}) {
  const router = Router()
  const requireLogin = requireCustomer(auth)
  const pending = new Map<string, Promise<AddressSuggestion>>()
  router.get('/address-refinement/status', requireLogin, (_req, res) => {
    res.set('Cache-Control', 'no-store').json({ available: Boolean(provider) })
  })
  router.post('/addresses/:id/refinement', requireLogin,
    createRateLimiter({ windowMs: 60 * 60 * 1000, limit: 20 }),
    validate('params', z.object({ id: z.uuid() })),
    validate('body', z.object({ consented: z.literal(true) }).strict()),
    async (req, res) => {
      res.set('Cache-Control', 'no-store')
      if (!provider) throw new AppError(503, 'ADDRESS_AI_UNAVAILABLE', 'Address help is unavailable. You can enter the details yourself.')
      const address = await addresses.find((req.customer as { id: string }).id, String(req.params.id))
      if (!address) throw new AppError(404, 'ADDRESS_NOT_FOUND', 'Address not found.')
      const addressFingerprint = createHash('sha256').update(JSON.stringify({ version: 1, model: ADDRESS_AI_MODEL, ...providerInput(address) })).digest('hex')
      const cached = await database.query<{ suggestion: unknown }>('select suggestion from delivery_address_refinements where address_id = $1 and input_hash = $2 and model = $3', [address.id, addressFingerprint, ADDRESS_AI_MODEL])
      let suggestion = suggestionSchema.safeParse(cached.rows[0]?.suggestion).data
      if (!suggestion) {
        const key = `${address.id}:${addressFingerprint}`
        let work = pending.get(key)
        if (!work) {
          work = (async () => {
            const proposed = suggestionSchema.parse(await provider(address))
            await database.query(`insert into delivery_address_refinements(address_id,input_hash,model,suggestion) values($1,$2,$3,$4::jsonb)
              on conflict(address_id) do update set input_hash=excluded.input_hash,model=excluded.model,suggestion=excluded.suggestion,updated_at=now()`, [address.id, addressFingerprint, ADDRESS_AI_MODEL, JSON.stringify(proposed)])
            return proposed
          })()
          pending.set(key, work)
        }
        try { suggestion = await work }
        catch { throw new AppError(503, 'ADDRESS_AI_UNAVAILABLE', 'Address help is unavailable. Your saved address has not changed; enter the details yourself.') }
        finally { if (pending.get(key) === work) pending.delete(key) }
      }
      // A proposal only. Normal address save and the customer's explicit confirmation remain mandatory.
      res.json({ available: true, addressFingerprint, suggestion, requiresReview: true })
    })
  return router
}
