import { Router, type NextFunction, type Request, type Response } from 'express'
import { fromNodeHeaders } from 'better-auth/node'
import { auth } from '../../shared/auth/auth.ts'
import { requireMemberPermission } from '../../shared/authorization/require-member-permission.ts'
import { sendApiError } from '../../shared/errors/error-response.ts'
import { getInboundSignalsForAttempt, organizationOfAttempt } from './inbound.service.ts'
import { MESSAGES, READ_PERMISSION, TRANSPORT_READ_PERMISSION, type InboundErrorCode } from './inbound.types.ts'
import { canonicalId, validatePage } from './inbound.validation.ts'

// A9.7 — exactly one read operation (implementation choice 6). There is NO POST, PUT, PATCH or DELETE, no webhook,
// callback, polling or receiver: ingestion is the internal ingestSyntheticInboundFixture only.
//   GET /api/claim-transport-attempts/:attemptId/inbound-signals   claimsTransport.read AND claimsInbound.read
// Precedence: no session is 401; a malformed id, query or any body is 400; the attempt resolves to its organization
// from the attempt row (as A9.6's own route), and a missing or foreign attempt, or a caller who is not a member, is the
// identical 404; a member missing either permission is 403. Only then does the service read: an attempt whose A9.6
// history is inconsistent is 409 CLAIMS_INBOUND_INTEGRITY, exactly as at ingestion (R1). Nothing is written or journaled.

export const inboundAttemptRouter = Router()

const STATUS: Readonly<Record<InboundErrorCode, number>> = {
  VALIDATION_ERROR: 400,
  NOT_FOUND: 404,
  FORBIDDEN: 403,
  CLAIMS_INBOUND_SOURCE_REFUSED: 409,
  CLAIMS_INBOUND_CONFLICT: 409,
  CLAIMS_INBOUND_INTEGRITY: 409,
}

const badRequest = (res: Response) => sendApiError(res, 400, 'VALIDATION_ERROR', MESSAGES.VALIDATION_ERROR)

async function requireSession(req: Request, res: Response, next: NextFunction) {
  const session = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) })
  if (!session) {
    sendApiError(res, 401, 'UNAUTHENTICATED', 'sign in required')
    return
  }
  next()
}

const hasBody = (body: unknown) => body !== undefined && body !== null && (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 0)

// Express 5 parses the query string into an object without a prototype; the page rules take a plain copy of its own
// keys (none → no page request).
const pageQueryOf = (req: Request): Record<string, unknown> | undefined =>
  Object.keys(req.query).length === 0 ? undefined : { ...req.query }

// The path id, the page query ({ after?, limit? } only, each a single string) and no body, before any lookup.
function requireReadInput(req: Request, res: Response, next: NextFunction) {
  if (canonicalId(req.params.attemptId) === null || hasBody(req.body)) return badRequest(res)
  const query = pageQueryOf(req)
  if (query !== undefined && Object.values(query).some((value) => typeof value !== 'string')) return badRequest(res)
  if (!validatePage(query).ok) return badRequest(res)
  next()
}

const organizationIdOfAttempt = (req: Request) => organizationOfAttempt(req.params.attemptId)

inboundAttemptRouter.get(
  '/:attemptId/inbound-signals',
  requireSession,
  requireReadInput,
  requireMemberPermission(organizationIdOfAttempt, TRANSPORT_READ_PERMISSION),
  requireMemberPermission(organizationIdOfAttempt, READ_PERMISSION),
  async (req, res) => {
    const query = pageQueryOf(req)
    const result = await getInboundSignalsForAttempt(req.params.attemptId, query)
    if (!result.ok) {
      sendApiError(res, STATUS[result.code], result.code, result.message)
      return
    }
    res.status(200).json(result.value)
  },
)
