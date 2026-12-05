import { Router, type Request, type Response } from 'express'
import { prisma } from '../../shared/database/prisma.ts'
import { requireMemberPermission } from '../../shared/authorization/require-member-permission.ts'
import { sendApiError } from '../../shared/errors/error-response.ts'
import { findFacility } from './claims-exchange-profile.repository.ts'
import { getProfileScope, getProfileVersion, registerProfile, reviewProfile, suspendProfile } from './claims-exchange-profile.service.ts'
import { type ProfileErrorCode, type ProfileResult, READ_PERMISSION, REGISTER_PERMISSION, REVIEW_PERMISSION, SUSPEND_PERMISSION } from './claims-exchange-profile.types.ts'
import { isProfileUuid, refusedReadRequest } from './claims-exchange-profile.validation.ts'

// A9.1 §9.1 — exactly five routes under one facility. The facility resolves to its organization before any work: no
// session is 401, another tenant's or a missing facility is the identical 404, a member without the permission is 403.
//   R1 POST /:facilityId/claims-exchange-profiles                                   integrationProfile.register
//   R2 POST /:facilityId/claims-exchange-profiles/:versionId/reviews                integrationProfile.review
//   R3 POST /:facilityId/claims-exchange-profiles/:versionId/suspensions            integrationProfile.suspend
//   R4 GET  /:facilityId/claims-exchange-profiles/:versionId                        integrationProfile.read
//   R5 GET  /:facilityId/claims-exchange-profiles/scopes/:routeType/:environment    integrationProfile.read
// There is no PUT, PATCH or DELETE, no org-wide search, secret retrieval, test-connection, send, submission, webhook,
// inbox, queue, DNS probe or any outbound call.

export const claimsExchangeProfileRouter = Router()

const STATUS: Partial<Record<ProfileErrorCode, number>> = {
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  CLAIMS_EXCHANGE_PROFILE_INVALID: 400,
  CLAIMS_EXCHANGE_PROFILE_REFERENCE_UNSAFE: 400,
  CLAIMS_EXCHANGE_PROFILE_ROUTE_NOT_REGISTERED: 400,
}
const statusFor = (code: ProfileErrorCode) => STATUS[code] ?? 409

async function organizationIdFromFacility(req: Request): Promise<string | null> {
  const facilityId = String(req.params.facilityId)
  if (!isProfileUuid(facilityId)) return null
  return (await findFacility(facilityId.toLowerCase(), prisma))?.organizationId ?? null
}

function answer<T>(res: Response, result: ProfileResult<T>, success: number) {
  if (!result.ok) {
    sendApiError(res, statusFor(result.code), result.code, result.message)
    return
  }
  res.status(success).json(result.value)
}

function refuseQuery(req: Request, res: Response): boolean {
  const keys = Object.keys(req.query)
  if (keys.length === 0) return false
  sendApiError(res, 400, 'CLAIMS_EXCHANGE_PROFILE_INVALID', `unsupported query parameter(s): ${keys.join(', ')}`)
  return true
}

const BASE = '/:facilityId/claims-exchange-profiles'
const canRegister = requireMemberPermission(organizationIdFromFacility, REGISTER_PERMISSION)
const canReview = requireMemberPermission(organizationIdFromFacility, REVIEW_PERMISSION)
const canSuspend = requireMemberPermission(organizationIdFromFacility, SUSPEND_PERMISSION)
const canRead = requireMemberPermission(organizationIdFromFacility, READ_PERMISSION)

claimsExchangeProfileRouter.post(BASE, canRegister, async (req, res) => {
  if (refuseQuery(req, res)) return
  answer(res, await registerProfile(String(req.params.facilityId), req.body, String(res.locals.actorUserId)), 201)
})

claimsExchangeProfileRouter.post(`${BASE}/:versionId/reviews`, canReview, async (req, res) => {
  if (refuseQuery(req, res)) return
  answer(res, await reviewProfile(String(req.params.facilityId), String(req.params.versionId), req.body, String(res.locals.actorUserId)), 201)
})

claimsExchangeProfileRouter.post(`${BASE}/:versionId/suspensions`, canSuspend, async (req, res) => {
  if (refuseQuery(req, res)) return
  answer(res, await suspendProfile(String(req.params.facilityId), String(req.params.versionId), req.body, String(res.locals.actorUserId)), 201)
})

// R5 is declared before R4 so that "scopes" is never read as a version id.
claimsExchangeProfileRouter.get(`${BASE}/scopes/:routeType/:environment`, canRead, async (req, res) => {
  const refused = refusedReadRequest(req.query, req.body)
  if (refused) {
    sendApiError(res, 400, 'CLAIMS_EXCHANGE_PROFILE_INVALID', refused)
    return
  }
  answer(res, await getProfileScope(String(req.params.facilityId), req.params.routeType, req.params.environment), 200)
})

claimsExchangeProfileRouter.get(`${BASE}/:versionId`, canRead, async (req, res) => {
  const refused = refusedReadRequest(req.query, req.body)
  if (refused) {
    sendApiError(res, 400, 'CLAIMS_EXCHANGE_PROFILE_INVALID', refused)
    return
  }
  answer(res, await getProfileVersion(String(req.params.facilityId), String(req.params.versionId)), 200)
})
