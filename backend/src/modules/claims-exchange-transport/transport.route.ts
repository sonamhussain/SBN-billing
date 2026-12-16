import { Router, type NextFunction, type Request, type Response } from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import { auth } from '../../shared/auth/auth.ts'
import { requireMemberPermission } from '../../shared/authorization/require-member-permission.ts'
import { sendApiError } from '../../shared/errors/error-response.ts'
import { findAttemptOwnership } from './transport.repository.ts'
import { getTransportAttempt, invokeSyntheticAttempt, organizationOfIntent, prepareSyntheticAttempt } from './transport.service.ts'
import { MESSAGES, PREPARE_PERMISSION, READ_PERMISSION, SIMULATE_PERMISSION, type TransportErrorCode, type TransportResult } from './transport.types.ts'
import { canonicalId, carriesQueryOrBody, validateInvocationBody, validatePrepareBody } from './transport.validation.ts'

// A9.6 — exactly the package's three operations (implementation choice 6), no PUT, PATCH or DELETE, no live transport,
// retry, acknowledgement, abandon or remittance action:
//   POST /api/claim-outbox-intents/:intentId/synthetic-attempts           claimsTransport.prepare  → CREATE_ATTEMPT only
//   POST /api/claim-transport-attempts/:attemptId/synthetic-invocations   claimsTransport.simulate → BEGIN, port, outcome
//   GET  /api/claim-transport-attempts/:attemptId                          claimsTransport.read
// Precedence: no session is 401; a malformed id or body is 400; the resource resolves to its organization and a missing
// or foreign resource, or a caller who is not a member, is the identical 404; a member missing the permission is 403.
// Only then does the service run. The actor comes from the session only.

export const transportIntentRouter = Router()
export const transportAttemptRouter = Router()

const STATUS: Readonly<Record<TransportErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  CLAIMS_TRANSPORT_NOT_ELIGIBLE: 409,
  CLAIMS_TRANSPORT_PREDECESSOR_MISMATCH: 409,
  CLAIMS_TRANSPORT_TRANSITION_REFUSED: 409,
  CLAIMS_TRANSPORT_CONFLICT: 409,
  CLAIMS_TRANSPORT_INTEGRITY: 409,
}

const badRequest = (res: Response) => sendApiError(res, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)

// No session is 401 before anything else is judged (T091).
async function requireSession(req: Request, res: Response, next: NextFunction) {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) })
  if (!session) {
    sendApiError(res, 401, 'UNAUTHENTICATED', 'sign in required')
    return
  }
  next()
}

// The path id, then the request shape, before any lookup (T011, T015).
const requirePathId = (param: 'intentId' | 'attemptId') => (req: Request, res: Response, next: NextFunction) => {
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

// The organization of the resource: the A9.5 intent through A9.5's own reader; the attempt's own row (T012, T092).
async function organizationIdOfIntent(req: Request): Promise<string | null> {
  return organizationOfIntent(req.params.intentId)
}
async function organizationIdOfAttempt(req: Request): Promise<string | null> {
  const id = canonicalId(req.params.attemptId)
  return id === null ? null : ((await findAttemptOwnership(id))?.organizationId ?? null)
}

// A NOT_ELIGIBLE refusal carries the reason naming the failed check (Safeguard 1); every other error keeps the
// three-field shape. Fixed messages only: no database text, no identifier, no echo of the request.
function answer<T>(res: Response, result: TransportResult<T>, status = 200) {
  if (!result.ok) {
    sendApiError(res, STATUS[result.code], result.code, result.message, result.reason)
    return
  }
  res.status(status).json(result.value)
}

transportIntentRouter.post(
  '/:intentId/synthetic-attempts',
  requireSession,
  requirePathId('intentId'),
  requireBody(validatePrepareBody),
  requireMemberPermission(organizationIdOfIntent, PREPARE_PERMISSION),
  async (req, res) => {
    const result = await prepareSyntheticAttempt(req.params.intentId, req.body, res.locals.actorUserId as string)
    if (!result.ok) return answer(res, result)
    // 201 for a newly prepared attempt; 200 for the intent's existing attempt, as it stands (T081).
    res.status(result.value.replayed ? 200 : 201).json(result.value.attempt)
  },
)

transportAttemptRouter.post(
  '/:attemptId/synthetic-invocations',
  requireSession,
  requirePathId('attemptId'),
  requireBody(validateInvocationBody),
  requireMemberPermission(organizationIdOfAttempt, SIMULATE_PERMISSION),
  async (req, res) => {
    const result = await invokeSyntheticAttempt(req.params.attemptId, req.body, res.locals.actorUserId as string)
    if (!result.ok) return answer(res, result)
    // 201: BEGIN_INVOCATION was recorded; the body is the attempt as it stands after the request.
    res.status(201).json(result.value.attempt)
  },
)

transportAttemptRouter.get(
  '/:attemptId',
  requireSession,
  requirePathId('attemptId'),
  requireNoInput,
  requireMemberPermission(organizationIdOfAttempt, READ_PERMISSION),
  async (req, res) => answer(res, await getTransportAttempt(req.params.attemptId)),
)
