import { Router, type NextFunction, type Request, type Response } from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import { auth } from '../../shared/auth/auth.ts'
import { requireMemberPermission } from '../../shared/authorization/require-member-permission.ts'
import { sendApiError } from '../../shared/errors/error-response.ts'
import { findFreezeOwnership } from '../claim-submission/claim-submission.repository.ts'
import { findIntentOwnership } from './outbox.repository.ts'
import { getOutboxIntent, listSubmissionOutboxIntents, recordOutboxEvent, registerOutboxIntent } from './outbox.service.ts'
import { GOVERN_PERMISSION, MESSAGES, READ_PERMISSION, REGISTER_PERMISSION, type OutboxErrorCode } from './outbox.types.ts'
import { canonicalId, carriesQueryOrBody, validateEventBody, validateIntentBody } from './outbox.validation.ts'

// A9.5 §8 — exactly four routes, no PUT, PATCH or DELETE, no transport, retry, acknowledgement or remittance action:
//   POST /api/claim-submissions/:submissionId/outbox-intents     claimsOutbox.register
//   GET  /api/claim-submissions/:submissionId/outbox-intents     claimsOutbox.read     → { items }
//   POST /api/claim-outbox-intents/:intentId/events              claimsOutbox.govern
//   GET  /api/claim-outbox-intents/:intentId                     claimsOutbox.read
// Precedence (D3 Phase A): no session is 401; a malformed id or body is 400; the resource resolves to its organization
// and a missing or foreign resource, or a caller who is not a member, is the identical 404; a member missing the
// permission is 403. Only then does the service run. The actor comes from the session only.

export const outboxSubmissionRouter = Router()
export const outboxIntentRouter = Router()

const STATUS: Readonly<Record<OutboxErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  CLAIMS_EXCHANGE_OUTBOX_NOT_RELEASED: 409,
  CLAIMS_EXCHANGE_OUTBOX_CORRECTION_CONFLICT: 409,
  CLAIMS_EXCHANGE_OUTBOX_KEY_CONFLICT: 409,
  CLAIMS_EXCHANGE_OUTBOX_TRANSITION_REFUSED: 409,
  CLAIMS_EXCHANGE_OUTBOX_PREDECESSOR_MISMATCH: 409,
  CLAIMS_EXCHANGE_OUTBOX_CONFLICT: 409,
  CLAIMS_EXCHANGE_OUTBOX_INTEGRITY: 409,
}

const badRequest = (res: Response) => sendApiError(res, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)

// A1 — no session is 401 before anything else is judged.
async function requireSession(req: Request, res: Response, next: NextFunction) {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) })
  if (!session) {
    sendApiError(res, 401, 'UNAUTHENTICATED', 'sign in required')
    return
  }
  next()
}

// A2 — the path id, then the request shape, before any lookup.
const requirePathId = (param: 'submissionId' | 'intentId') => (req: Request, res: Response, next: NextFunction) => {
  if (canonicalId(req.params[param]) === null) return badRequest(res)
  next()
}
const requireBody = (validate: (body: unknown) => { ok: boolean }) => (req: Request, res: Response, next: NextFunction) => {
  if (carriesQueryOrBody(req.query, undefined) || !validate(req.body).ok) return badRequest(res)
  next()
}
const requireNoInput = (req: Request, res: Response, next: NextFunction) => {
  if (carriesQueryOrBody(req.query, req.body)) return badRequest(res)
  next()
}

// A3 — the organization of the resource (A6.7's freeze ownership; the intent's own row).
async function organizationIdOfSubmission(req: Request): Promise<string | null> {
  const id = canonicalId(req.params.submissionId)
  return id === null ? null : ((await findFreezeOwnership(id))?.organizationId ?? null)
}
async function organizationIdOfIntent(req: Request): Promise<string | null> {
  const id = canonicalId(req.params.intentId)
  return id === null ? null : ((await findIntentOwnership(id))?.organizationId ?? null)
}

function answer<T>(res: Response, result: { ok: true; value: T } | { ok: false; code: OutboxErrorCode; message: string }, status = 200) {
  if (!result.ok) {
    sendApiError(res, STATUS[result.code], result.code, result.message)
    return
  }
  res.status(status).json(result.value)
}

outboxSubmissionRouter.post(
  '/:submissionId/outbox-intents',
  requireSession,
  requirePathId('submissionId'),
  requireBody(validateIntentBody),
  requireMemberPermission(organizationIdOfSubmission, REGISTER_PERMISSION),
  async (req, res) => {
    const result = await registerOutboxIntent(req.params.submissionId, req.body, res.locals.actorUserId as string)
    if (!result.ok) return answer(res, result)
    // 201 for a newly recorded intent; 200 for the exact replay (D4).
    res.status(result.value.replayed ? 200 : 201).json(result.value.intent)
  },
)

outboxSubmissionRouter.get(
  '/:submissionId/outbox-intents',
  requireSession,
  requirePathId('submissionId'),
  requireNoInput,
  requireMemberPermission(organizationIdOfSubmission, READ_PERMISSION),
  async (req, res) => answer(res, await listSubmissionOutboxIntents(req.params.submissionId)),
)

outboxIntentRouter.post(
  '/:intentId/events',
  requireSession,
  requirePathId('intentId'),
  requireBody(validateEventBody),
  requireMemberPermission(organizationIdOfIntent, GOVERN_PERMISSION),
  async (req, res) => answer(res, await recordOutboxEvent(req.params.intentId, req.body, res.locals.actorUserId as string), 201),
)

outboxIntentRouter.get(
  '/:intentId',
  requireSession,
  requirePathId('intentId'),
  requireNoInput,
  requireMemberPermission(organizationIdOfIntent, READ_PERMISSION),
  async (req, res) => answer(res, await getOutboxIntent(req.params.intentId)),
)
