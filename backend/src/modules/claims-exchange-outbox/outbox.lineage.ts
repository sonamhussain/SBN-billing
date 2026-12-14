import { createHash } from 'node:crypto'
import { LINEAGE_ALGORITHM } from './outbox.types.ts'

// A9.5 D5.3 — the correction lineage digest (A9-OUTBOX-LINEAGE-1), A9.5's own frozen algorithm because A6.9 exports no
// digest: the lowercase hex SHA-256 of this UTF-8 text, LF-joined, with no trailing LF:
//   A9-OUTBOX-LINEAGE-1
//   claim=<claimId>
//   <correctionLinkId>|<priorSubmissionId>|<correctedSubmissionId>|<reasonCode>     (one line per link, chain order)
// An empty chain gives the digest of the first two lines. Pure and deterministic for the same chain (T038).

export type LineageLink = { correctionLinkId: string; priorSubmissionId: string; correctedSubmissionId: string; reasonCode: string }

export function lineageText(claimId: string, links: readonly LineageLink[]): string {
  return [LINEAGE_ALGORITHM, `claim=${claimId}`, ...links.map((l) => `${l.correctionLinkId}|${l.priorSubmissionId}|${l.correctedSubmissionId}|${l.reasonCode}`)].join('\n')
}

export function correctionLineageDigest(claimId: string, links: readonly LineageLink[]): string {
  return createHash('sha256').update(Buffer.from(lineageText(claimId, links), 'utf8')).digest('hex')
}
