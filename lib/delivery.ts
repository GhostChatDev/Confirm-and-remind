// Delivery slice scheduler: claim -> send push -> (only if zero working pushes) one email.
// Pure logic over small interfaces: the DB is real Postgres in production AND in tests
// (PGlite); only the push service and email provider are mocked in tests.

export type DueTask = { task_id: string; user_id: string; title: string; due_at: string };
export type PushSub = { id: string; user_id: string; endpoint: string; p256dh: string; auth: string };
export type ClaimStatus = 'sent-push' | 'sent-email' | 'failed';

export interface DeliveryDb {
  /** Atomically claim due occurrences (single conditional statement). Two overlapping
   *  runs never receive the same task. Stale 'claimed' rows (crashed run) may be re-claimed. */
  claimDue(now: Date, token: string, staleMs: number, limit: number): Promise<DueTask[]>;
  listSubs(userId: string): Promise<PushSub[]>;
  deleteSub(subId: string): Promise<void>;
  /** Finish a claim. Conditional on the token so a stale run cannot overwrite a newer one. */
  finishClaim(taskId: string, token: string, status: ClaimStatus, detail?: string): Promise<void>;
  userEmail(userId: string): Promise<string | null>;
}

/** Resolves on success; rejects with { statusCode?: number } on failure. */
export type SendPush = (sub: PushSub, payload: string) => Promise<void>;
export type SendEmail = (to: string, subject: string, text: string) => Promise<void>;
export type DeliveryEvent = { task_id: string; event: 'claimed' | 'sent-push' | 'sent-email' | 'failed'; detail?: string };
export type LogFn = (e: DeliveryEvent) => void;

export type DeliveryResult = { claimed: number; push: number; email: number; failed: number };

const goneStatus = (err: unknown): boolean => {
  const code = (err as { statusCode?: number })?.statusCode;
  return code === 404 || code === 410;
};

export async function runDelivery(
  db: DeliveryDb,
  sendPush: SendPush,
  sendEmail: SendEmail,
  opts: { now?: Date; token?: string; staleMs?: number; limit?: number; log?: LogFn } = {},
): Promise<DeliveryResult> {
  const now = opts.now ?? new Date();
  const token = opts.token ?? crypto.randomUUID();
  const log = opts.log ?? ((e) => console.log(JSON.stringify({ slice: 'delivery', ...e })));
  const res: DeliveryResult = { claimed: 0, push: 0, email: 0, failed: 0 };
  const due = await db.claimDue(now, token, opts.staleMs ?? 5 * 60 * 1000, opts.limit ?? 100);

  for (const task of due) {
    res.claimed += 1;
    log({ task_id: task.task_id, event: 'claimed' });
    const payload = JSON.stringify({ title: 'Reminder', body: task.title, taskId: task.task_id });
    let pushed = 0;
    let lastError = '';
    try {
      const subs = await db.listSubs(task.user_id);
      for (const sub of subs) {
        try {
          await sendPush(sub, payload);
          pushed += 1;
        } catch (err) {
          lastError = String((err as Error)?.message || err);
          if (goneStatus(err)) await db.deleteSub(sub.id); // push service says this device is gone
        }
      }
      if (pushed > 0) {
        await db.finishClaim(task.task_id, token, 'sent-push');
        log({ task_id: task.task_id, event: 'sent-push', detail: `${pushed} device(s)` });
        res.push += 1;
        continue; // never push AND email for the same occurrence
      }
      // Zero working push subscriptions: exactly one fallback email.
      const to = await db.userEmail(task.user_id);
      if (!to) throw new Error('No working push subscription and no email on file');
      await sendEmail(to, 'Reminder: ' + task.title, `Your reminder "${task.title}" was due at ${task.due_at} (UTC).\n\n— Confirm & Remind`);
      await db.finishClaim(task.task_id, token, 'sent-email');
      log({ task_id: task.task_id, event: 'sent-email' });
      res.email += 1;
    } catch (err) {
      const detail = (lastError ? lastError + '; ' : '') + String((err as Error)?.message || err);
      await db.finishClaim(task.task_id, token, 'failed', detail.slice(0, 500));
      log({ task_id: task.task_id, event: 'failed', detail });
      res.failed += 1; // terminal: a failed occurrence is never retried forever
    }
  }
  return res;
}
