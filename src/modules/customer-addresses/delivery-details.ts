import { z } from 'zod'
export const deliveryDetailsSchema = z
  .object({
    building: z.string().trim().max(100).default(''),
    towerWing: z.string().trim().max(100).default(''),
    floor: z.string().trim().max(100).default(''),
    unit: z.string().trim().max(100).default(''),
    lane: z.string().trim().max(100).default(''),
  })
  .strict()
export type DeliveryDetails = z.infer<typeof deliveryDetailsSchema>
export type AddressDeliveryDetails = { deliveryDetails?: Partial<DeliveryDetails>; deliveryDetailsConfirmed?: boolean }
export const addressDeliveryDetailsSchema = z.object({
  deliveryDetails: deliveryDetailsSchema.optional(),
  deliveryDetailsConfirmed: z.boolean().optional(),
})
/** Database snapshots may predate the new fields. Do not guess missing details from free text. */
export const readDeliveryDetails = (value: unknown): Partial<DeliveryDetails> => {
  const parsed = deliveryDetailsSchema.safeParse(value ?? {})
  return parsed.success ? parsed.data : {}
}
/** Confirmation belongs to one version of the address/details, never to a later silent edit. */
export function resolveDeliveryDetailsUpdate(
  previous: AddressDeliveryDetails,
  input: AddressDeliveryDetails,
  addressChanged: boolean,
): Required<AddressDeliveryDetails> {
  const deliveryDetails = input.deliveryDetails ?? previous.deliveryDetails ?? {}
  const changed =
    addressChanged ||
    JSON.stringify(deliveryDetailsSchema.parse(deliveryDetails)) !==
      JSON.stringify(deliveryDetailsSchema.parse(previous.deliveryDetails ?? {}))
  return {
    deliveryDetails,
    deliveryDetailsConfirmed: input.deliveryDetailsConfirmed ?? (!changed && Boolean(previous.deliveryDetailsConfirmed)),
  }
}
