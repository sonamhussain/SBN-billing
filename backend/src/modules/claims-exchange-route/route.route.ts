import { Router, type Request } from 'express'
import { prisma } from '../../shared/database/prisma.ts'
import { requireMemberPermission } from '../../shared/authorization/require-member-permission.ts'
import { sendApiError } from '../../shared/errors/error-response.ts'
import { findFacilityById } from '../facility/facility.repository.ts'
import { READ_PERMISSION } from '../claims-exchange-profile/claims-exchange-profile.types.ts'
import { FACILITY_READ_PERMISSION, MESSAGES, type RouteSelectionCode } from './route.types.ts'
import { getRouteCandidate } from './route.service.ts'
import { canonicalFacilityId, carriesQueryOrBody } from './route.validation.ts'

// A9.2 §5 — exactly one read-only route:
//   GET /:facilityId/claims-exchange-route-candidates/:routeType/:environment   facility.read AND integrationProfile.read
// The facility resolves to its organization through A2 before any work: no session is 401; a missing, malformed or
// foreign facility (or a caller who is not a member) is the identical 404; a member missing either permission is 403.
// There is no POST, PUT, PATCH or DELETE, no search, no secret retrieval and no outbound call.

export const claimsExchangeRouteRouter = Router()

const STATUS: Readonly<Record<RouteSelectionCode, number>> = { VALIDATION_ERROR: 400, NOT_FOUND: 404, INTEGRITY_CONFLICT: 409 }

async function organizationIdOfFacility(req: Request): Promise<string | null> {
  const facilityId = canonicalFacilityId(req.params.facilityId)
  if (facilityId === null) return null
  return (await findFacilityById(facilityId, prisma))?.organizationId ?? null
}

const canReadFacility = requireMemberPermission(organizationIdOfFacility, FACILITY_READ_PERMISSION)
const canReadProfile = requireMemberPermission(organizationIdOfFacility, READ_PERMISSION)

claimsExchangeRouteRouter.get('/:facilityId/claims-exchange-route-candidates/:routeType/:environment', canReadFacility, canReadProfile, async (req, res) => {
  if (carriesQueryOrBody(req.query, req.body)) {
    sendApiError(res, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)
    return
  }
  const result = await getRouteCandidate(req.params.facilityId, req.params.routeType, req.params.environment)
  if (!result.ok) {
    sendApiError(res, STATUS[result.code], result.code, MESSAGES[result.code])
    return
  }
  res.status(200).json(result.value)
})
