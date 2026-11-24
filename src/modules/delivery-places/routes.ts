import { Router, type Request } from 'express'
import { validate } from '../../http/validate.js'
import { requireAdmin, requireTrustedOrigin } from '../auth/middleware.js'
import { requireCustomer } from '../customer-auth/routes.js'
import type { AuthService } from '../auth/service.js'
import type { CustomerAuthService } from '../customer-auth/service.js'
import type { AuditWriter } from '../audit/audit.js'
import { recordIdParamsSchema } from '../master-data/shared.js'
import {
  placeCreateSchema,
  placeAssignSchema,
  placeAssignParamsSchema,
  type PlaceCreate,
  placeSearchSchema,
  placeListSchema,
  placeUpdateSchema,
  placeMergeSchema,
  type PlaceSearch,
  type PlaceList,
  type PlaceUpdate,
} from './schema.js'
import type { DeliveryPlaceRepository } from './repository.js'
export function createCustomerDeliveryPlaceRouter({ auth, places }: { auth: CustomerAuthService; places: DeliveryPlaceRepository }) {
  const router = Router()
  router.use(requireCustomer(auth))
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  router.get('/', validate('query', placeSearchSchema), async (req, res) => {
    res.json({ places: await places.search((req.customer as { id: string }).id, req.query as unknown as PlaceSearch) })
  })
  return router
}
export function createAdminDeliveryPlaceRouter({
  auth,
  places,
  audit,
  allowedOrigins,
}: {
  auth: AuthService
  places: DeliveryPlaceRepository
  audit: AuditWriter
  allowedOrigins: string[]
}) {
  const router = Router()
  router.use(requireTrustedOrigin(allowedOrigins), requireAdmin(auth))
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store')
    next()
  })
  const idOf = (req: Request) => (req.params as { id: string }).id
  router.get('/', validate('query', placeListSchema), async (req, res) => {
    res.json(await places.list(req.query as unknown as PlaceList))
  })
  router.post('/', validate('body', placeCreateSchema), async (req, res) => {
    const place = await places.create(req.body as PlaceCreate)
    await audit({
      adminId: (req.admin as { id: string }).id,
      action: 'delivery_place_created',
      details: { placeId: place.id },
      ip: req.ip ?? null,
    })
    res.status(201).json({ place })
  })
  router.patch('/:id', validate('params', recordIdParamsSchema), validate('body', placeUpdateSchema), async (req, res) => {
    const place = await places.update(idOf(req), req.body as PlaceUpdate)
    await audit({
      adminId: (req.admin as { id: string }).id,
      action: 'delivery_place_updated',
      details: { placeId: place.id, status: place.status },
      ip: req.ip ?? null,
    })
    res.json({ place })
  })
  router.post('/:id/merge', validate('params', recordIdParamsSchema), validate('body', placeMergeSchema), async (req, res) => {
    const targetId = (req.body as { targetId: string }).targetId
    const place = await places.merge(idOf(req), targetId)
    await audit({
      adminId: (req.admin as { id: string }).id,
      action: 'delivery_place_merged',
      details: { placeId: idOf(req), targetId },
      ip: req.ip ?? null,
    })
    res.json({ place })
  })
  return router
}

export function createAdminAddressGroupingRouter({
  auth,
  places,
  audit,
  allowedOrigins,
}: {
  auth: AuthService
  places: DeliveryPlaceRepository
  audit: AuditWriter
  allowedOrigins: string[]
}) {
  const router = Router()
  router.use(requireTrustedOrigin(allowedOrigins), requireAdmin(auth))
  router.patch(
    '/:customerId/addresses/:addressId/delivery-place',
    validate('params', placeAssignParamsSchema),
    validate('body', placeAssignSchema),
    async (req, res) => {
      const { customerId, addressId } = req.params as { customerId: string; addressId: string }
      const address = await places.assign(customerId, addressId, (req.body as { deliveryPlaceId: string | null }).deliveryPlaceId)
      await audit({
        adminId: (req.admin as { id: string }).id,
        action: 'customer_delivery_place_assigned',
        details: { customerId, addressId, deliveryPlaceId: address.deliveryPlaceId },
        ip: req.ip ?? null,
      })
      res.json({ address })
    },
  )
  return router
}
