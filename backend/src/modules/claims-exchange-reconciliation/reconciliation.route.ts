import { Router, type NextFunction, type Request, type Response } from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import { auth } from '../../shared/auth/auth.ts'
import { requireMemberPermission } from '../../shared/authorization/require-member-permission.ts'
import { prisma } from '../../shared/database/prisma.ts'
import { sendApiError } from '../../shared/errors/error-response.ts'
import { findFacilityById } from '../facility/facility.repository.ts'
// The A9.6 export its own GET route uses for the membership check: the attempt row's organization only.
import { findAttemptOwnership } from '../claims-exchange-transport/transport.repository.ts'
import {
  getReconciliationCase,
  getReconciliationCaseOfAttempt,
  listFacilityReconciliationQueue,
  openReconciliationCase,
  organizationOfCase,
  recordReconciliationEvent,
} from './reconciliation.service.ts'
import { MESSAGES, OPEN_PERMISSION, READ_PERMISSION, RECORD_PERMISSION, type ReconErrorCode, type ReconResult } from './reconciliation.types.ts'
import { canonicalId, carriesQueryOrBody, validateEventBody, validateOpenBody, validateQueuePage } from './reconciliation.validation.ts'

// A9.8 §07 — exactly the package's five operations, no PUT, PATCH or DELETE, and no ingest, send, resend, retry or payer
// status route:
//   POST /api/claim-transport-attempts/:attemptId/reconciliation-cases   claimsReconciliation.open
//   GET  /api/claim-transport-attempts/:attemptId/reconciliation-cases   claimsReconciliation.read
//   POST /api/claim-reconciliation-cases/:caseId/events                  claimsReconciliation.record
//   GET  /api/claim-reconciliation-cases/:caseId                         claimsReconciliation.read
//   GET  /api/facilities/:facilityId/reconciliation-queue                claimsReconciliation.read
// Precedence (§07 ACCESS): no session is 401; a path id that is not a UUID names nothing and is 400 before any lookup; a
// missing or foreign resource, or a caller who is not a member, is the identical 404; a member missing the permission is
// 403; a malformed body or query is 400; a controlled refusal is 409; a database failure is 503. The actor comes from the
// session only.

export const reconciliationAttemptRouter = Router()
export const reconciliationCaseRouter = Router()
export const reconciliationQueueRouter = Router()

const STATUS: Readonly<Record<ReconErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  CLAIMS_RECONCILIATION_NOT_UNCERTAIN: 409,
  CLAIMS_RECONCILIATION_PREDECESSOR_MISMATCH: 409,
  CLAIMS_RECONCILIATION_TRANSITION_REFUSED: 409,
  CLAIMS_RECONCILIATION_RETRY_NOT_AUTHORIZED: 409,
  CLAIMS_RECONCILIATION_EVIDENCE_INCOMPLETE: 409,
  CLAIMS_RECONCILIATION_CONFLICT: 409,
  CLAIMS_RECONCILIATION_INTEGRITY: 409,
  CLAIMS_RECONCILIATION_UNAVAILABLE: 503,
}

const badRequest = (res: Response) => sendApiError(res, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)
const answer = <T>(res: Response, result: ReconResult<T>, send: (value: T) => void) => {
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

const requirePathId = (param: 'attemptId' | 'caseId' | 'facilityId') => (req: Request, res: Response, next: NextFunction) => {
  if (canonicalId(req.params[param]) === null) return badRequest(res)
  next()
}

const organizationIdOfAttempt = async (req: Request) => {
  const id = canonicalId(req.params.attemptId)
  return id === null ? null : ((await findAttemptOwnership(id))?.organizationId ?? null)
}
const organizationIdOfCase = (req: Request) => organizationOfCase(req.params.caseId)
const organizationIdOfFacility = async (req: Request) => {
  const id = canonicalId(req.params.facilityId)
  return id === null ? null : ((await findFacilityById(id, prisma))?.organizationId ?? null)
}

const actorOf = (res: Response) => res.locals.actorUserId as string

reconciliationAttemptRouter.post(
  '/:attemptId/reconciliation-cases',
  requireSession,
  requirePathId('attemptId'),
  requireMemberPermission(organizationIdOfAttempt, OPEN_PERMISSION),
  async (req, res) => {
    if (carriesQueryOrBody(req.query, undefined) || !validateOpenBody(req.body).ok) return badRequest(res)
    // 201 for a newly opened case; 200 for the attempt's existing case, as it stands (T039).
    answer(res, await openReconciliationCase(req.params.attemptId, req.body, actorOf(res)), (value) => res.status(value.replayed ? 200 : 201).json(value.case))
  },
)

reconciliationAttemptRouter.get(
  '/:attemptId/reconciliation-cases',
  requireSession,
  requirePathId('attemptId'),
  requireMemberPermission(organizationIdOfAttempt, READ_PERMISSION),
  async (req, res) => {
    if (carriesQueryOrBody(req.query, req.body)) return badRequest(res)
    answer(res, await getReconciliationCaseOfAttempt(req.params.attemptId), (value) => res.status(200).json(value))
  },
)

reconciliationCaseRouter.post(
  '/:caseId/events',
  requireSession,
  requirePathId('caseId'),
  requireMemberPermission(organizationIdOfCase, RECORD_PERMISSION),
  async (req, res) => {
    if (carriesQueryOrBody(req.query, undefined)) return badRequest(res)
    const request = validateEventBody(req.body)
    if (!request.ok) return answer(res, request, () => undefined)
    // 201 for a recorded event; 200 for a RECORD_SNAPSHOT of an unchanged checkpoint, which records nothing (S08).
    answer(res, await recordReconciliationEvent(req.params.caseId, req.body, actorOf(res)), (value) => res.status(value.replayed ? 200 : 201).json(value.case))
  },
)

reconciliationCaseRouter.get(
  '/:caseId',
  requireSession,
  requirePathId('caseId'),
  requireMemberPermission(organizationIdOfCase, READ_PERMISSION),
  async (req, res) => {
    if (carriesQueryOrBody(req.query, req.body)) return badRequest(res)
    answer(res, await getReconciliationCase(req.params.caseId), (value) => res.status(200).json(value))
  },
)

reconciliationQueueRouter.get(
  '/:facilityId/reconciliation-queue',
  requireSession,
  requirePathId('facilityId'),
  requireMemberPermission(organizationIdOfFacility, READ_PERMISSION),
  async (req, res) => {
    if (carriesQueryOrBody(undefined, req.body) || !validateQueuePage(req.query).ok) return badRequest(res)
    answer(res, await listFacilityReconciliationQueue(req.params.facilityId, req.query), (value) => res.status(200).json(value))
  },
)
