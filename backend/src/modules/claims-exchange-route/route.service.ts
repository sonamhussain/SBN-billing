// A9.2 §4 — one READ ONLY snapshot, owner readers only, no writes. Every read of one selection shares one REPEATABLE READ
// transaction: the A2 facility identity, A9.1's scope view, A9.1's version view of the scope's latest version, and the
// transaction timestamp. Nothing is locked, written, journaled or called outside. A database failure is thrown as the
// truthful operational error it is; no candidate is ever invented.

import { Prisma } from '../../../generated/prisma/client.ts'
import type { DbClient } from '../../shared/database/database.types.ts'
import { withReadSnapshot } from '../../shared/database/read-snapshot.ts'
import { findFacilityById } from '../facility/facility.repository.ts'
import { getProfileScopeOn, getProfileVersionOn } from '../claims-exchange-profile/claims-exchange-profile.service.ts'
import { MESSAGES, type ConsistencyCheck, type RouteSelection, type RouteSelectionCode } from './route.types.ts'
import { selectCandidate } from './route.selector.ts'
import { canonicalFacilityId, validateRouteRequest } from './route.validation.ts'

// The refused consistency check, kept for the acceptance suite; it never reaches a client.
export type RouteSelectionDetail = RouteSelection | { ok: false; code: RouteSelectionCode; message: string; check: ConsistencyCheck }

const refuse = (code: RouteSelectionCode, check?: ConsistencyCheck): RouteSelectionDetail =>
  check ? { ok: false, code, message: MESSAGES[code], check } : { ok: false, code, message: MESSAGES[code] }

async function readSnapshotInstant(tx: DbClient): Promise<string> {
  const [row] = await tx.$queryRaw<{ at: string }[]>(
    Prisma.sql`SELECT to_char(transaction_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`,
  )
  return row.at
}

// PRECONDITION (correction 1): no authorization happens here. Call it only from an already authorized context; in A9.2
// its only caller is the A9.2 route, after both permission checks.
export async function selectRouteCandidateOf(facilityId: string, routeType: unknown, environment: unknown, tx: DbClient): Promise<RouteSelection> {
  return selectRouteCandidateDetailOf(facilityId, routeType, environment, tx)
}

export async function selectRouteCandidateDetailOf(facilityId: unknown, routeType: unknown, environment: unknown, tx: DbClient): Promise<RouteSelectionDetail> {
  // §3 step 1 — malformed, unknown or unregistered route/environment: VALIDATION_ERROR before any read.
  const request = validateRouteRequest(routeType, environment)
  if (!request.ok) return refuse('VALIDATION_ERROR')
  // §3 step 2 — malformed, missing or foreign facility: the identical NOT_FOUND (C2).
  const id = canonicalFacilityId(facilityId)
  if (id === null) return refuse('NOT_FOUND')
  const facility = await findFacilityById(id, tx)
  if (!facility) return refuse('NOT_FOUND')

  // §3 step 3 — A9.1's own refusals: NOT_FOUND stays NOT_FOUND; any other refusal is an integrity conflict.
  const scope = await getProfileScopeOn(id, request.value.routeType, request.value.environment, tx)
  if (!scope.ok) return scope.code === 'NOT_FOUND' ? refuse('NOT_FOUND') : refuse('INTEGRITY_CONFLICT', 'OWNER_REFUSAL')
  let version: unknown = null
  const latest = (scope.value as { latestVersion?: unknown }).latestVersion
  if (latest !== null && typeof latest === 'object' && typeof (latest as { versionId?: unknown }).versionId === 'string') {
    const read = await getProfileVersionOn(id, (latest as { versionId: string }).versionId, tx)
    if (!read.ok) return refuse('INTEGRITY_CONFLICT', 'OWNER_REFUSAL')
    version = read.value
  }
  const evaluatedAt = await readSnapshotInstant(tx)

  const selected = selectCandidate({
    request: { facilityId: id, ...request.value },
    facility: { id: facility.id, organizationId: facility.organizationId },
    scope: scope.value,
    version,
    evaluatedAt,
  })
  return selected.ok ? selected : refuse('INTEGRITY_CONFLICT', selected.check)
}

// The HTTP entry: one read-only snapshot for the whole selection.
export async function getRouteCandidate(facilityId: unknown, routeType: unknown, environment: unknown): Promise<RouteSelection> {
  const result = await withReadSnapshot(undefined, (tx) => selectRouteCandidateDetailOf(facilityId, routeType, environment, tx))
  if (result.ok) return result
  return { ok: false, code: result.code, message: result.message }
}
