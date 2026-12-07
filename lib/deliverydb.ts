// Postgres adapter for the delivery slice. The scheduler connects directly (SUPABASE_DB_URL)
// as the table owner; client-facing access goes through Supabase RLS (same-owner policies).
// The claim is ONE conditional statement: two overlapping cron runs can never both claim
// the same task. Terminal claims (sent-push / sent-email / failed) are never re-claimed.
import type { DeliveryDb, DueTask, PushSub, ClaimStatus } from './delivery';

export interface SqlClient {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export function makeDeliveryDb(sql: SqlClient): DeliveryDb {
  return {
    async claimDue(now: Date, token: string, staleMs: number, limit: number): Promise<DueTask[]> {
      const staleCutoff = new Date(now.getTime() - staleMs).toISOString();
      // A task is claimable when active + due AND it has no claim row, or only a stale
      // 'claimed' row (a run that crashed mid-send). ON CONFLICT re-checks that condition
      // after waiting on a concurrent inserter, so exactly one run wins.
      const { rows } = await sql.query(
        `insert into public.delivery_claims (task_id, token, status, claimed_at, updated_at)
         select t.id, $2, 'claimed', $1, now()
         from public.delivery_tasks t
         where t.status = 'active' and t.due_at <= $1
           and not exists (
             select 1 from public.delivery_claims c
             where c.task_id = t.id
               and (c.status <> 'claimed' or c.claimed_at > $3)
           )
         order by t.due_at
         limit $4
         on conflict (task_id) do update
           set token = $2, status = 'claimed', detail = null, claimed_at = $1, updated_at = now()
           where public.delivery_claims.status = 'claimed' and public.delivery_claims.claimed_at <= $3
         returning task_id`,
        [now.toISOString(), token, staleCutoff, limit],
      );
      if (!rows.length) return [];
      const ids = rows.map((r) => r.task_id as string);
      const { rows: tasks } = await sql.query(
        `select id, user_id, title, due_at from public.delivery_tasks where id = any($1::uuid[])`,
        [ids],
      );
      return tasks.map((t) => ({
        task_id: t.id as string, user_id: t.user_id as string, title: t.title as string,
        due_at: new Date(t.due_at as string).toISOString(),
      }));
    },
    async listSubs(userId: string): Promise<PushSub[]> {
      const { rows } = await sql.query(
        `select id, user_id, endpoint, p256dh, auth from public.delivery_push_subscriptions where user_id = $1`,
        [userId],
      );
      return rows as unknown as PushSub[];
    },
    async deleteSub(subId: string): Promise<void> {
      await sql.query(`delete from public.delivery_push_subscriptions where id = $1`, [subId]);
    },
    async finishClaim(taskId: string, token: string, status: ClaimStatus, detail?: string): Promise<void> {
      await sql.query(
        `update public.delivery_claims set status = $3, detail = $4, updated_at = now()
         where task_id = $1 and token = $2 and status = 'claimed'`,
        [taskId, token, status, detail ?? null],
      );
    },
    async userEmail(userId: string): Promise<string | null> {
      const { rows } = await sql.query(`select email from auth.users where id = $1`, [userId]);
      return (rows[0]?.email as string | null) ?? null;
    },
  };
}

/** Production client: a pg Pool on SUPABASE_DB_URL (direct connection, never the anon key). */
let pool: SqlClient | null = null;
export async function productionDb(): Promise<DeliveryDb> {
  const url = process.env.SUPABASE_DB_URL || process.env.DATABASE_URL;
  if (!url) throw new Error('SUPABASE_DB_URL is not set');
  if (!pool) {
    const { Pool } = await import('pg');
    const p = new Pool({ connectionString: url, max: 2 });
    pool = { query: (text, params) => p.query(text, params as unknown[]) };
  }
  return makeDeliveryDb(pool);
}
