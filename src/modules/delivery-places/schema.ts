import { z } from 'zod'
export const addressGroupingSchema = z.object({
  addressKind: z.enum(['society', 'independent', 'unspecified']).optional(),
  deliveryPlaceId: z.string().uuid().nullable().optional(),
  deliveryPlaceName: z.string().trim().max(150).optional(),
  locality: z.string().trim().max(150).optional(),
})
export type AddressGrouping = z.infer<typeof addressGroupingSchema>
export const placeSearchSchema = z.object({
  external: z.literal("1").optional(),
  pinCode: z.string().regex(/^[1-9][0-9]{5}$/),
  kind: z.enum(['society', 'locality']),
  search: z.string().trim().max(100).default(''),
})
export const placeListSchema = z.object({
  search: z.string().trim().max(100).default(''),
  pinCode: z.union([z.literal(''), z.string().regex(/^[1-9][0-9]{5}$/)]).default(''),
  kind: z.enum(['', 'society', 'locality']).default(''),
  status: z.enum(['', 'pending', 'approved', 'merged']).default(''),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
})
export const placeUpdateSchema = z.object({
  name: z.string().trim().min(2).max(150),
  locality: z.string().trim().max(150).default(''),
  status: z.enum(['pending', 'approved']),
})
export const placeCreateSchema = placeUpdateSchema.extend({
  pinCode: z.string().regex(/^[1-9][0-9]{5}$/),
  kind: z.enum(['society', 'locality']),
})
export const placeAssignSchema = z.object({ deliveryPlaceId: z.string().uuid().nullable() })
export const placeAssignParamsSchema = z.object({ customerId: z.string().uuid(), addressId: z.string().uuid() })
export const placeMergeSchema = z.object({ targetId: z.string().uuid() })
export type PlaceSearch = z.infer<typeof placeSearchSchema>
export type PlaceList = z.infer<typeof placeListSchema>
export type PlaceCreate = z.infer<typeof placeCreateSchema>
export type PlaceUpdate = z.infer<typeof placeUpdateSchema>
/** Conservative normalization: punctuation/spacing, never translation or fuzzy equality. */
export const normalizePlaceName = (name: string) =>
  name
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{P}\p{Z}\s]+/gu, ' ')
    .trim()
