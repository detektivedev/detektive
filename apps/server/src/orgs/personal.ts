import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { ServerDatabase } from '../db/index.js';
import { member, organization, session as sessionTable } from '../db/schema.js';

export interface PersonalOrganization {
  id: string;
  name: string;
  slug: string;
}

function buildPersonalSlug(userId: string): string {
  const clean = userId
    .toLowerCase()
    .replaceAll(/[^a-z0-9]/g, '')
    .slice(0, 16);
  return `personal-${clean || randomUUID().slice(0, 12)}`;
}

/**
 * Ensures the given user owns a default "Personal" organization workspace so every
 * user (including solo developers) has a real tenant-isolated organization ID.
 */
export async function ensurePersonalOrganization(
  db: ServerDatabase,
  userId: string,
): Promise<PersonalOrganization> {
  const existingMemberships = await db
    .select({
      id: organization.id,
      name: organization.name,
      slug: organization.slug,
      metadata: organization.metadata,
    })
    .from(member)
    .innerJoin(organization, eq(member.organizationId, organization.id))
    .where(eq(member.userId, userId));

  const personal = existingMemberships.find((row) => {
    if (!row.metadata) return false;
    try {
      const parsed = JSON.parse(row.metadata) as { personal?: unknown };
      return parsed.personal === true;
    } catch {
      return false;
    }
  });
  if (personal) {
    return { id: personal.id, name: personal.name, slug: personal.slug };
  }

  const firstOrg = existingMemberships.at(0);
  if (firstOrg) {
    return { id: firstOrg.id, name: firstOrg.name, slug: firstOrg.slug };
  }

  const orgId = randomUUID();
  const slug = buildPersonalSlug(userId);
  const name = 'Personal';

  await db
    .insert(organization)
    .values({
      id: orgId,
      name,
      slug,
      metadata: JSON.stringify({ personal: true }),
    })
    .onConflictDoNothing();

  const createdRows = await db
    .select({ id: organization.id, name: organization.name, slug: organization.slug })
    .from(organization)
    .where(eq(organization.slug, slug))
    .limit(1);
  const created = createdRows.at(0);
  if (!created) {
    throw new Error('Failed to create personal organization workspace.');
  }

  const existingMember = await db
    .select({ id: member.id })
    .from(member)
    .where(eq(member.organizationId, created.id))
    .limit(1);
  if (existingMember.length === 0) {
    await db.insert(member).values({
      id: randomUUID(),
      organizationId: created.id,
      userId,
      role: 'owner',
    });
  }

  return created;
}

/**
 * Ensures the user has a personal organization and activates it on the current session
 * when `activeOrganizationId` is still null (for sessions created before personal orgs existed).
 */
export async function ensureActiveOrganizationForSession(
  db: ServerDatabase,
  userId: string,
  sessionId: string,
): Promise<string> {
  const org = await ensurePersonalOrganization(db, userId);
  await db
    .update(sessionTable)
    .set({ activeOrganizationId: org.id, updatedAt: new Date() })
    .where(eq(sessionTable.id, sessionId));
  return org.id;
}
