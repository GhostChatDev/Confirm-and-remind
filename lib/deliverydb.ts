// DeliveryDb over real Postgres (supabase/delivery/001_delivery_slice.sql).
// The claim is ONE conditional INSERT ... ON CONFLICT statement: two overlapping
// scheduler runs can never both receive the same occurrence. Row locks
// (FOR UPDATE SKIP LOCKED) keep concurrent runs from even contending.
import type { DeliveryDb, DueTask, PushSub, ClaimStatus } from './delivery';

export type QueryFn = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;

export function createDeliveryDb(query: QueryFn): DeliveryDb {
  return {
    async claimDue(now: Date, token: string, staleMs: number, limit: number): Promise<DueTask[]> {
      // A task is claimable when active + due, and it has no claim row yet OR its
      // claim is a stale 'claimed' (a run that died mid-send). 'sent-push',
      // 'sent-email' and 'failed' are terminal: never claimed again.
      const claimed = await query(
        `with due as (
           select t.id
           from public.delivery_tasks t
           left join public.delivery_claims c on c.task_id = t.id
           where t.status = 'active' and t.due_at <= $1
             and (c.task_id is null
                  or (c.status = 'claimed'
                      and c.claimed_at < $1::timestamptz - make_interval(secs => $3::double precision / 1000)))
           order by t.due_at
           limit $4
           for update of t skip locked
         )
         insert into public.delivery_claims (task_id, token, status, claimed_at, updated_at)
         select id, $2, 'claimed', $1, $1 from due
         on conflict (task_id) do update
           set token = $2, status = 'claimed', claimed_at = $1, updated_at = $1
           where public.delivery_claims.status = 'claimed'
             and public.delivery_claims.claimed_at < $1::timestamptz - make_interval(secs => $3::double precision / 1000)
         returning task_id`,
        [now.toISOString(), token, staleMs, limit],
      );
      const ids = (claimed.rows as { task_id: string }[]).map((r) => r.task_id);
      if (ids.length === 0) return [];
      const tasks = await query(
        `select id as task_id, user_id, title, due_at from public.delivery_tasks where id = any($1::uuid[])`,
        [ids],
      );
      return (tasks.rows as { task_id: string; user_id: string; title: string; due_at: Date | string }[]).map((r) => ({
        task_id: r.task_id,
        user_id: r.user_id,
        title: r.title,
        due_at: new Date(r.due_at).toISOString(),
      }));
    },

    async listSubs(userId: string): Promise<PushSub[]> {
      const r = await query(
        `select id, user_id, endpoint, p256dh, auth from public.delivery_push_subscriptions where user_id = $1`,
        [userId],
      );
      return r.rows as PushSub[];
    },

    async deleteSub(subId: string): Promise<void> {
      await query(`delete from public.delivery_push_subscriptions where id = $1`, [subId]);
    },

    async finishClaim(taskId: string, token: string, status: ClaimStatus, detail?: string): Promise<void> {
      // Conditional on the token AND still-'claimed': a stale run can never
      // overwrite the result of the run that re-claimed after it.
      await query(
        `update public.delivery_claims set status = $3, detail = $4, updated_at = now()
         where task_id = $1 and token = $2 and status = 'claimed'`,
        [taskId, token, status, detail ?? null],
      );
    },

    async userEmail(userId: string): Promise<string | null> {
      const r = await query(`select email from auth.users where id = $1`, [userId]);
      const row = r.rows[0] as { email: string | null } | undefined;
      return row?.email ?? null;
    },
  };
}
