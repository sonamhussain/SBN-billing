import { Router, type NextFunction, type Request, type Response } from 'express'
import { requireMemberPermission } from '../../shared/authorization/require-member-permission.ts'
import { sendApiError } from '../../shared/errors/error-response.ts'
import { findFreezeOwnership } from '../claim-submission/claim-submission.repository.ts'
import { carriesQueryOrBody } from '../claims-exchange-route/route.validation.ts'
import { prepareDubaiMapping } from './map.service.ts'
import { MESSAGES, REQUIRED_PERMISSIONS, type MappingErrorCode } from './map.types.ts'
import { canonicalId } from './map.validation.ts'

// A9.4 D14 — exactly one read-only route:
//   GET /:submissionId/dubai-claim-mappings/:messageFamily/:mode/:routeType/:environment
// claimFreeze.read AND codingRelease.read AND facility.read AND integrationProfile.read AND external_identifier.read
// (all five already exist; no new permission). A malformed submission id is 400 (as A6.7's own reads). The submission
// resolves to its organization before any work: no session is 401; a missing or foreign submission, or a caller who is
// not a member, is the identical 404; a member missing any permission is 403. There is no query, body, POST, PUT, PATCH
// or DELETE, and the response never carries bytes, XML or a value (T081).

export const dubaiClaimMappingRouter = Router()

const STATUS: Readonly<Record<MappingErrorCode, number>> = { VALIDATION_ERROR: 400, NOT_FOUND: 404, INTEGRITY_CONFLICT: 409 }

// A malformed submission id is a safe 400 before any lookup (as A6.7's own submission reads).
function requireSubmissionId(req: Request, res: Response, next: NextFunction) {
  if (canonicalId(req.params.submissionId) === null) {
    sendApiError(res, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)
    return
  }
  next()
}

async function organizationIdOfSubmission(req: Request): Promise<string | null> {
  const submissionId = canonicalId(req.params.submissionId)
  if (submissionId === null) return null
  return (await findFreezeOwnership(submissionId))?.organizationId ?? null
}

const permissionChecks = REQUIRED_PERMISSIONS.map((permission) => requireMemberPermission(organizationIdOfSubmission, permission))

dubaiClaimMappingRouter.get(
  '/:submissionId/dubai-claim-mappings/:messageFamily/:mode/:routeType/:environment',
  requireSubmissionId,
  ...permissionChecks,
  async (req, res) => {
    if (carriesQueryOrBody(req.query, req.body)) {
      sendApiError(res, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)
      return
    }
    const outcome = await prepareDubaiMapping({
      submissionId: req.params.submissionId,
      messageFamily: req.params.messageFamily,
      mode: req.params.mode,
      routeType: req.params.routeType,
      environment: req.params.environment,
    })
    if (!outcome.ok) {
      sendApiError(res, STATUS[outcome.code], outcome.code, outcome.message)
      return
    }
    // The bounded result only; outputBytes never leaves the process.
    res.status(200).json(outcome.value.result)
  },
)
