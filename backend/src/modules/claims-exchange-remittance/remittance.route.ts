import { Router, type NextFunction, type Request, type Response } from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import { auth } from '../../shared/auth/auth.ts'
import { requireMemberPermission } from '../../shared/authorization/require-member-permission.ts'
import { sendApiError } from '../../shared/errors/error-response.ts'
// The A6.7 export its own routes use for the membership check: the freeze's organization only.
import { findFreezeOwnership } from '../claim-submission/claim-submission.repository.ts'
import { getRemittanceEvidence, getRemittanceHandoff, listRemittanceEvidence, organizationOfEnvelope, stageSyntheticRemittance } from './remittance.service.ts'
import { MESSAGES, READ_PERMISSION, STAGE_PERMISSION, type RemitErrorCode, type RemitResult } from './remittance.types.ts'
import { canonicalId, carriesQueryOrBody, validateInventoryPage, validateStageBody } from './remittance.validation.ts'

// A9.9 §08 — exactly the four approved metadata-only operations, no PUT, PATCH or DELETE, and no upload, webhook, import,
// posting or global list route:
//   POST /api/claim-submissions/:id/synthetic-remittance-evidence   remittanceEvidence.stage
//   GET  /api/claim-submissions/:id/remittance-evidence             remittanceEvidence.read
//   GET  /api/remittance-evidence/:id                               remittanceEvidence.read
//   GET  /api/remittance-evidence/:id/a7-handoff                    remittanceEvidence.read
// Precedence: no session is 401; a path id that is not a UUID names nothing and is 400 before any lookup; a missing or
// foreign resource, or a caller who is not a member, is the identical 404; a member missing the permission is 403; a
// malformed body or query is 400; a controlled refusal is 409; a database failure is 503. The actor comes from the session
// only.

export const submissionRemittanceRouter = Router()
export const remittanceEvidenceRouter = Router()

const STATUS: Readonly<Record<RemitErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  CLAIMS_REMITTANCE_CONFLICT: 409,
  CLAIMS_REMITTANCE_INTEGRITY: 409,
  CLAIMS_REMITTANCE_UNAVAILABLE: 503,
}

const badRequest = (res: Response) => sendApiError(res, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)
const answer = <T>(res: Response, result: RemitResult<T>, send: (value: T) => void) => {
  if (result.ok) send(result.value)
  else sendApiError(res, STATUS[result.code], result.code, result.message) // the internal check id is never sent
}

async function requireSession(req: Request, res: Response, next: NextFunction) {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) })
  if (!session) {
    sendApiError(res, 401, 'UNAUTHENTICATED', 'sign in required')
    return
  }
  next()
}

const requirePathId = (req: Request, res: Response, next: NextFunction) => {
  if (canonicalId(req.params.id) === null) return badRequest(res)
  next()
}

const organizationIdOfSubmission = async (req: Request) => {
  const id = canonicalId(req.params.id)
  return id === null ? null : ((await findFreezeOwnership(id))?.organizationId ?? null)
}
const organizationIdOfEnvelope = (req: Request) => organizationOfEnvelope(req.params.id)

submissionRemittanceRouter.post(
  '/:id/synthetic-remittance-evidence',
  requireSession,
  requirePathId,
  requireMemberPermission(organizationIdOfSubmission, STAGE_PERMISSION),
  async (req, res) => {
    if (carriesQueryOrBody(req.query, undefined) || !validateStageBody(req.body).ok) return badRequest(res)
    // 201 for a new record, a quarantined one included; 200 for an exact replay, which records nothing.
    answer(res, await stageSyntheticRemittance(req.params.id, req.body, res.locals.actorUserId as string), (value) => res.status(value.replayed ? 200 : 201).json(value.evidence))
  },
)

submissionRemittanceRouter.get(
  '/:id/remittance-evidence',
  requireSession,
  requirePathId,
  requireMemberPermission(organizationIdOfSubmission, READ_PERMISSION),
  async (req, res) => {
    if (carriesQueryOrBody(undefined, req.body) || !validateInventoryPage(req.query).ok) return badRequest(res)
    answer(res, await listRemittanceEvidence(req.params.id, req.query), (value) => res.status(200).json(value))
  },
)

remittanceEvidenceRouter.get(
  '/:id',
  requireSession,
  requirePathId,
  requireMemberPermission(organizationIdOfEnvelope, READ_PERMISSION),
  async (req, res) => {
    if (carriesQueryOrBody(req.query, req.body)) return badRequest(res)
    answer(res, await getRemittanceEvidence(req.params.id), (value) => res.status(200).json(value))
  },
)

remittanceEvidenceRouter.get(
  '/:id/a7-handoff',
  requireSession,
  requirePathId,
  requireMemberPermission(organizationIdOfEnvelope, READ_PERMISSION),
  async (req, res) => {
    if (carriesQueryOrBody(req.query, req.body)) return badRequest(res)
    answer(res, await getRemittanceHandoff(req.params.id), (value) => res.status(200).json(value))
  },
)
