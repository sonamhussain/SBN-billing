import { Router, type NextFunction, type Request, type Response } from 'express'
import { requireMemberPermission } from '../../shared/authorization/require-member-permission.ts'
import { sendApiError } from '../../shared/errors/error-response.ts'
import { carriesQueryOrBody } from '../claims-exchange-route/route.validation.ts'
import { findEncounterOwnership } from '../prior-authorization/prior-authorization.repository.ts'
import { COMMON_PERMISSIONS, MESSAGES, READ_PERMISSION_OF_KIND, type IntentCode } from './exchange-intent.types.ts'
import { planExchangeIntent } from './exchange-intent.service.ts'
import { canonicalId, isIntentKind } from './exchange-intent.validation.ts'

// A9.3 §7 — exactly one read-only route, with an optional exact source:
//   GET /:encounterId/exchange-intents/:kind/:routeType/:environment{/:sourceId}
// encounter.read AND facility.read AND integrationProfile.read, plus eligibilityVerification.read for ELIGIBILITY_CHECK
// or priorAuthorization.read for PRIOR_AUTH_CHECK. The Encounter resolves to its organization before any work: no
// session is 401; a missing, malformed or foreign Encounter (or a caller who is not a member) is the identical 404; a
// member missing any permission is 403. An unknown kind needs no extra permission and is refused 400 by the function.
// There is no POST, PUT, PATCH or DELETE, no staged-response endpoint, no search and no outbound call.

export const exchangeIntentRouter = Router()

const STATUS: Readonly<Record<IntentCode, number>> = { VALIDATION_ERROR: 400, NOT_FOUND: 404, INTEGRITY_CONFLICT: 409 }

async function organizationIdOfEncounter(req: Request): Promise<string | null> {
  const encounterId = canonicalId(req.params.encounterId)
  if (encounterId === null) return null
  return (await findEncounterOwnership(encounterId))?.patient.organizationId ?? null
}

const commonChecks = COMMON_PERMISSIONS.map((permission) => requireMemberPermission(organizationIdOfEncounter, permission))
const kindChecks = {
  ELIGIBILITY_CHECK: requireMemberPermission(organizationIdOfEncounter, READ_PERMISSION_OF_KIND.ELIGIBILITY_CHECK),
  PRIOR_AUTH_CHECK: requireMemberPermission(organizationIdOfEncounter, READ_PERMISSION_OF_KIND.PRIOR_AUTH_CHECK),
}

function kindPermission(req: Request, res: Response, next: NextFunction) {
  const kind = req.params.kind
  if (!isIntentKind(kind)) {
    next()
    return
  }
  return kindChecks[kind](req, res, next)
}

exchangeIntentRouter.get('/:encounterId/exchange-intents/:kind/:routeType/:environment{/:sourceId}', ...commonChecks, kindPermission, async (req, res) => {
  if (carriesQueryOrBody(req.query, req.body)) {
    sendApiError(res, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)
    return
  }
  const result = await planExchangeIntent({
    kind: req.params.kind,
    encounterId: req.params.encounterId,
    routeType: req.params.routeType,
    environment: req.params.environment,
    sourceId: req.params.sourceId,
  })
  if (!result.ok) {
    sendApiError(res, STATUS[result.code], result.code, result.message)
    return
  }
  res.status(200).json(result.value)
})
