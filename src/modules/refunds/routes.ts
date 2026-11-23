import { Router, type Request, type Response } from 'express'
import { z } from 'zod'
import { validate } from '../../http/validate.js'
import { createRateLimiter } from '../../http/rate-limit.js'
import { readCookie, requireAdmin, requireTrustedOrigin, SESSION_COOKIE } from '../auth/middleware.js'
import { sha256 } from '../auth/crypto.js'
import type { AuthService, SignedInAdmin } from '../auth/service.js'
import type { RefundService } from './service.js'

const params = z.object({ kind: z.enum(['adjustment', 'wallet']), id: z.uuid() })
const confirmBody = z.object({ reviewToken: z.string().min(1).max(3000), password: z.string().min(1).max(200), acknowledged: z.literal(true) }).strict()
export function createAdminRefundRouter({ auth, refunds, allowedOrigins }: { auth: AuthService; refunds: RefundService; allowedOrigins: string[] }): Router {
  const router = Router()
  router.use(requireTrustedOrigin(allowedOrigins), requireAdmin(auth))
  const limit = createRateLimiter({ windowMs: 15 * 60_000, limit: 15 })
  const actorOf = (request: Request) => ({ adminId: (request.admin as SignedInAdmin).id, sessionHash: sha256(readCookie(request.headers.cookie, SESSION_COOKIE) ?? ''), ip: request.ip ?? null })
  const sourceOf = (request: Request) => params.parse(request.params)
  router.post('/:kind/:id/review', validate('params', params), async (request: Request, response: Response) => {
    response.json(await refunds.review(sourceOf(request), actorOf(request)))
  })
  router.post('/:kind/:id/confirm', limit, validate('params', params), validate('body', confirmBody), async (request: Request, response: Response) => {
    const body = confirmBody.parse(request.body)
    await auth.verifyActionPassword(request.admin as SignedInAdmin, body.password, { ip: request.ip ?? null, userAgent: request.get('user-agent') ?? null })
    response.status(202).json({ batch: await refunds.confirm(sourceOf(request), body.reviewToken, actorOf(request)) })
  })
  router.post('/:kind/:id/check', limit, validate('params', params), async (request: Request, response: Response) => {
    response.json({ batch: await refunds.check(sourceOf(request)) })
  })
  return router
}
