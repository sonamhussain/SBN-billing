// Builds the synthetic harness baseline on an EMPTY, freshly migrated database, using the exact ids and credentials
// already in backend/.env (nothing in .env changes; nothing secret is printed). Used only to (re)build the encrypted
// CI database snapshot; see tools/regression/README.md.
//   step "base"   - Org A and Org B, the A1 facility in Org A, the A2 payer of Org B (their .env ids), and the admin and
//                   viewer users through Better Auth's own server-side user and credential creation;
//   step "viewer" - after `npm run authz:bootstrap:dev`, the viewer's ORG_VIEWER membership of Org A.
// Run from backend/:  node --env-file=.env ../tools/regression/ci-baseline.mts base|viewer
// DATABASE_URL may be overridden in the shell (a shell value wins over .env), so the baseline goes into the CI database.
import { prisma } from '../../backend/src/shared/database/prisma.ts'
import { auth } from '../../backend/src/shared/auth/auth.ts'

const env = (key: string) => {
  const value = process.env[key]
  if (!value) throw new Error(`missing ${key}`)
  return value
}
const step = process.argv[2]
const orgA = env('A1_IT_ORGANIZATION_ID')
const orgB = env('A1_IT_OTHER_ORGANIZATION_ID')

async function ensureUser(email: string, password: string, name: string) {
  const existing = await prisma.user.findFirst({ where: { email } })
  if (existing) return { id: existing.id, created: false }
  const context = await auth.$context
  const user = await context.internalAdapter.createUser({ email, name, emailVerified: false }, { method: 'email-password' })
  await context.internalAdapter.linkAccount({ userId: user.id, providerId: 'credential', issuer: 'local:credential', accountId: user.id, password: await context.password.hash(password) })
  return { id: user.id as string, created: true }
}

async function main() {
  if (step === 'base') {
    await prisma.organization.upsert({ where: { id: orgA }, update: {}, create: { id: orgA, name: 'Synthetic Integration Organization A' } })
    await prisma.organization.upsert({ where: { id: orgB }, update: {}, create: { id: orgB, name: 'Synthetic Integration Organization B' } })
    await prisma.facility.upsert({ where: { id: env('A1_IT_FACILITY_ID') }, update: {}, create: { id: env('A1_IT_FACILITY_ID'), organizationId: orgA, name: 'Synthetic Integration Facility' } })
    await prisma.payer.upsert({ where: { id: env('A2_IT_OTHER_ORG_PAYER_ID') }, update: {}, create: { id: env('A2_IT_OTHER_ORG_PAYER_ID'), organizationId: orgB, displayName: 'Synthetic Integration Payer B' } })
    const admin = await ensureUser(env('A1_IT_ADMIN_EMAIL'), env('A1_IT_ADMIN_PASSWORD'), 'Synthetic Integration Admin')
    const viewer = await ensureUser(env('A1_IT_VIEWER_EMAIL'), env('A1_IT_VIEWER_PASSWORD'), 'Synthetic Integration Viewer')
    console.log(`base ready: Org A, Org B, facility, payer; admin ${admin.created ? 'created' : 'existed'}; viewer ${viewer.created ? 'created' : 'existed'}`)
  } else if (step === 'viewer') {
    const viewer = await prisma.user.findFirstOrThrow({ where: { email: env('A1_IT_VIEWER_EMAIL') } })
    const role = await prisma.role.findUniqueOrThrow({ where: { code: 'ORG_VIEWER' } })
    const membership = await prisma.organizationMembership.upsert({ where: { organizationId_userId: { organizationId: orgA, userId: viewer.id } }, update: {}, create: { organizationId: orgA, userId: viewer.id } })
    await prisma.membershipRole.upsert({ where: { membershipId_roleId: { membershipId: membership.id, roleId: role.id } }, update: {}, create: { membershipId: membership.id, roleId: role.id } })
    console.log('viewer membership ready: ORG_VIEWER of Org A')
  } else {
    throw new Error('step must be base or viewer')
  }
}

main()
  .catch((error) => {
    console.error('baseline failed:', error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
