// Delivery slice tests on REAL Postgres (PGlite): the claim statement, exactly-once
// sending, cancelled tasks, and the push/email fallback rule. Only the push service
// and the email provider are mocked — no real network calls.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { runDelivery } from '../lib/delivery';
import { createDeliveryDb } from '../lib/deliverydb';

const U = '11111111-1111-4111-8111-111111111111';
const V = '22222222-2222-4222-8222-222222222222';

let pg: PGlite;
const query = async (sql: string, params: unknown[] = []) => {
  const r = await pg.query(sql, params);
  return { rows: r.rows as unknown[] };
};

async function addTask(userId: string, title: string, dueAt: string, status = 'active') {
  const r = await pg.query(
    `insert into public.delivery_tasks (user_id, title, due_at, status) values ($1, $2, $3, $4) returning id`,
    [userId, title, dueAt, status],
  );
  return (r.rows[0] as { id: string }).id;
}
async function addSub(userId: string, endpoint: string) {
  const r = await pg.query(
    `insert into public.delivery_push_subscriptions (user_id, endpoint, p256dh, auth)
     values ($1, $2, 'key', 'auth') returning id`,
    [userId, endpoint],
  );
  return (r.rows[0] as { id: string }).id;
}
async function claimRows() {
  const r = await pg.query(`select task_id, status from public.delivery_claims order by task_id`);
  return r.rows as { task_id: string; status: string }[];
}

const PAST = '2026-12-07T12:00:00.000Z';
const NOW = new Date('2026-12-07T12:05:00.000Z');

beforeEach(async () => {
  pg = new PGlite();
  await pg.exec(readFileSync(join(__dirname, '../supabase/delivery/001_delivery_slice.sql'), 'utf8'));
  await pg.query(`insert into auth.users (id, email) values ($1, 'alex@example.com'), ($2, 'blake@example.com')`, [U, V]);
}, 60000);

describe('exactly-once delivery (real Postgres claims)', () => {
  it('two sequential runs over the same due task send exactly once', async () => {
    const id = await addTask(U, 'Call the bank', PAST);
    await addSub(U, 'https://push.example/one');
    const push = vi.fn(async () => {});
    const email = vi.fn(async () => {});
    const db = createDeliveryDb(query);
    const r1 = await runDelivery(db, push, email, { now: NOW });
    const r2 = await runDelivery(db, push, email, { now: NOW });
    expect(r1).toMatchObject({ claimed: 1, push: 1, email: 0, failed: 0 });
    expect(r2.claimed).toBe(0);
    expect(push).toHaveBeenCalledTimes(1);
    expect(email).toHaveBeenCalledTimes(0);
    expect(await claimRows()).toEqual([{ task_id: id, status: 'sent-push' }]);
  });

  it('two CONCURRENT runs never both send the same occurrence', async () => {
    await addTask(U, 'Pay rent', PAST);
    await addSub(U, 'https://push.example/one');
    const push = vi.fn(async () => {});
    const email = vi.fn(async () => {});
    const db = createDeliveryDb(query);
    const [a, b] = await Promise.all([
      runDelivery(db, push, email, { now: NOW }),
      runDelivery(db, push, email, { now: NOW }),
    ]);
    expect(a.claimed + b.claimed).toBe(1);
    expect(push).toHaveBeenCalledTimes(1);
    expect(email).toHaveBeenCalledTimes(0);
    expect((await claimRows()).length).toBe(1);
  });

  it('a cancelled past-due task produces zero pushes and zero emails, across repeated runs', async () => {
    await addTask(U, 'Cancelled thing', PAST, 'cancelled');
    await addSub(U, 'https://push.example/one');
    const push = vi.fn(async () => {});
    const email = vi.fn(async () => {});
    const db = createDeliveryDb(query);
    for (let i = 0; i < 3; i++) {
      const r = await runDelivery(db, push, email, { now: NOW });
      expect(r.claimed).toBe(0);
    }
    expect(push).toHaveBeenCalledTimes(0);
    expect(email).toHaveBeenCalledTimes(0);
    expect(await claimRows()).toHaveLength(0);
  });

  it('a failed send is terminal: marked failed, never retried on later runs', async () => {
    const id = await addTask(U, 'Broken device only', PAST);
    await addSub(U, 'https://push.example/broken');
    const push = vi.fn(async () => { throw Object.assign(new Error('push service down'), { statusCode: 500 }); });
    const email = vi.fn(async () => {});
    // No email on file for this user: the send fails and must stay failed.
    await pg.query(`update auth.users set email = null where id = $1`, [U]);
    const db = createDeliveryDb(query);
    const r1 = await runDelivery(db, push, email, { now: NOW });
    const r2 = await runDelivery(db, push, email, { now: NOW });
    expect(r1).toMatchObject({ claimed: 1, failed: 1 });
    expect(r2.claimed).toBe(0);
    expect(push).toHaveBeenCalledTimes(1);
    expect(await claimRows()).toEqual([{ task_id: id, status: 'failed' }]);
  });

  it('a claim abandoned by a crashed run is recovered after the stale window', async () => {
    await addTask(U, 'Crash recovery', PAST);
    await addSub(U, 'https://push.example/one');
    const db = createDeliveryDb(query);
    // Simulate a run that claimed and died: claim row stays 'claimed'.
    const stolen = await db.claimDue(NOW, 'dead-run', 5 * 60 * 1000, 100);
    expect(stolen).toHaveLength(1);
    const tooSoon = await runDelivery(db, vi.fn(async () => {}), vi.fn(async () => {}), { now: NOW });
    expect(tooSoon.claimed).toBe(0); // still inside the stale window: no double send
    const later = new Date(NOW.getTime() + 6 * 60 * 1000);
    const push = vi.fn(async () => {});
    const r = await runDelivery(db, push, vi.fn(async () => {}), { now: later });
    expect(r.claimed).toBe(1);
    expect(push).toHaveBeenCalledTimes(1);
  });
});

describe('push / email fallback rule', () => {
  it('user with NO subscription gets exactly ONE email and no push', async () => {
    await addTask(U, 'Email fallback', PAST);
    const push = vi.fn(async () => {});
    const email = vi.fn(async () => {});
    const db = createDeliveryDb(query);
    const r1 = await runDelivery(db, push, email, { now: NOW });
    const r2 = await runDelivery(db, push, email, { now: NOW });
    expect(r1).toMatchObject({ claimed: 1, push: 0, email: 1, failed: 0 });
    expect(r2.claimed).toBe(0);
    expect(email).toHaveBeenCalledTimes(1);
    expect(email.mock.calls[0][0]).toBe('alex@example.com');
    expect(push).toHaveBeenCalledTimes(0);
  });

  it('user WITH a working subscription gets push and NO email', async () => {
    await addTask(U, 'Push wins', PAST);
    await addSub(U, 'https://push.example/one');
    const push = vi.fn(async () => {});
    const email = vi.fn(async () => {});
    const r = await runDelivery(createDeliveryDb(query), push, email, { now: NOW });
    expect(r).toMatchObject({ push: 1, email: 0 });
    expect(email).toHaveBeenCalledTimes(0);
  });

  it('subscriptions the push service reports gone (404/410) are deleted; email fallback still fires once', async () => {
    await addTask(U, 'Gone device', PAST);
    const subId = await addSub(U, 'https://push.example/gone');
    const push = vi.fn(async () => { throw Object.assign(new Error('gone'), { statusCode: 410 }); });
    const email = vi.fn(async () => {});
    const db = createDeliveryDb(query);
    const r = await runDelivery(db, push, email, { now: NOW });
    expect(r).toMatchObject({ push: 0, email: 1 });
    const left = await pg.query(`select id from public.delivery_push_subscriptions where id = $1`, [subId]);
    expect(left.rows).toHaveLength(0);
    expect(email).toHaveBeenCalledTimes(1);
  });

  it('a user only ever receives their OWN tasks (claims join per user)', async () => {
    await addTask(U, 'Alex task', PAST);
    await addTask(V, 'Blake task', PAST);
    await addSub(U, 'https://push.example/alex');
    await addSub(V, 'https://push.example/blake');
    const seen: string[] = [];
    const push = vi.fn(async (sub: { endpoint: string }, payload: string) => {
      seen.push(sub.endpoint + '|' + (JSON.parse(payload) as { body: string }).body);
    });
    const r = await runDelivery(createDeliveryDb(query), push, vi.fn(async () => {}), { now: NOW });
    expect(r.push).toBe(2);
    expect(seen.sort()).toEqual([
      'https://push.example/alex|Alex task',
      'https://push.example/blake|Blake task',
    ]);
  });
});
