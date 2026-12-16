import { and, eq, inArray, sql } from 'drizzle-orm';
import type { db } from '@/db';
import { memberProfiles, user } from '@/db/schema';

// The designated Tech lead also administers the workspace. Never route by display name or client input.
export async function productLead(executor: Pick<typeof db, 'select'>) {
  const email = process.env.PRODUCT_TECH_LEAD_EMAIL?.trim().toLowerCase() || 'rutwik.shinde@urbangabru.in';
  const [lead] = await executor.select({ id: user.id, name: user.name }).from(user)
    .innerJoin(memberProfiles, eq(memberProfiles.userId, user.id))
    .where(and(eq(user.email, email), inArray(user.role, ['admin', 'tech_lead']),
      sql`${user.banned} IS NOT TRUE`, eq(memberProfiles.isActive, true)));
  return lead;
}
