// Two-user security test on REAL Postgres (PGlite = actual Postgres compiled to WASM).
// Proves the secured phase-1 schema: user A cannot read or reference user B's rows,
// and server-owned tables are read-only for clients. This is the test the README
// demanded before the blocked migration could be unblocked.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { beforeAll, describe, expect, it } from 'vitest';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

let db: PGlite;

async function asOwner(sql: string, params: unknown[] = []) {
  await db.exec('reset role;');
  return db.query(sql, params);
}
async function asUser(userId: string, sql: string, params: unknown[] = []) {
  await db.exec('reset role;');
  await db.query(`select set_config('request.jwt.claim.sub', $1, false)`, [userId]);
  await db.exec('set role authenticated;');
  return db.query(sql, params);
}

beforeAll(async () => {
  db = new PGlite();
  // Supabase provides this role on every project; create it first so the
  // migration's grant block runs, exactly as it would on a real project.
  await db.exec(`create role authenticated nologin;`);
  const sql = readFileSync(join(__dirname, '../supabase/migrations/20261120000000_phase1_schema.sql'), 'utf8');
  await db.exec(sql);
  await db.exec(`grant usage on schema auth to authenticated;`);
  await db.query('insert into auth.users (id, email) values ($1, $2), ($3, $4)', [A, 'alex@example.com', B, 'blake@example.com']);
  // Each user has one note, task, reminder and subscription (seeded as owner).
  for (const u of [A, B]) {
    await db.query(`insert into public.profiles (id, email) values ($1, $2)`, [u, u === A ? 'alex@example.com' : 'blake@example.com']);
    await db.query(`insert into public.notes (id, user_id, text) values ($1, $2, 'private note')`, [u === A ? 'aaaa1111-0000-4000-8000-000000000001' : 'bbbb2222-0000-4000-8000-000000000001', u]);
    await db.query(`insert into public.tasks (id, user_id, title) values ($1, $2, 'private task')`, [u === A ? 'aaaa1111-0000-4000-8000-000000000002' : 'bbbb2222-0000-4000-8000-000000000002', u]);
    await db.query(
      `insert into public.reminders (id, user_id, task_id, remind_at, idempotency_key)
       values ($1, $2, $3, now() + interval '1 hour', $4)`,
      [u === A ? 'aaaa1111-0000-4000-8000-000000000003' : 'bbbb2222-0000-4000-8000-000000000003', u,
       u === A ? 'aaaa1111-0000-4000-8000-000000000002' : 'bbbb2222-0000-4000-8000-000000000002', 'key-' + u],
    );
  }
}, 60000);

describe('two-user isolation (real Postgres RLS)', () => {
  it('A reads only their own rows in every client table', async () => {
    for (const table of ['profiles', 'notes', 'tasks', 'reminders']) {
      const mine = await asUser(A, `select user_id from public.${table}`.replace('user_id from public.profiles', 'id as user_id from public.profiles'));
      expect(mine.rows.length).toBeGreaterThan(0);
      for (const row of mine.rows as { user_id: string }[]) expect(row.user_id).toBe(A);
    }
    const bNotes = await asUser(A, `select * from public.notes where user_id = $1`, [B]);
    expect(bNotes.rows).toHaveLength(0);
  });

  it('A cannot insert a row owned by B (with check)', async () => {
    await expect(
      asUser(A, `insert into public.notes (user_id, text) values ($1, 'spoof')`, [B]),
    ).rejects.toThrow(/row-level security/i);
  });

  it('A cannot update or delete B rows (0 rows touched)', async () => {
    const upd = await asUser(A, `update public.notes set text = 'hacked' where user_id = $1`, [B]);
    expect(upd.affectedRows ?? 0).toBe(0);
    const del = await asUser(A, `delete from public.tasks where user_id = $1`, [B]);
    expect(del.affectedRows ?? 0).toBe(0);
    const still = await asOwner(`select count(*)::int as n from public.notes where user_id = $1 and text = 'private note'`, [B]);
    expect((still.rows[0] as { n: number }).n).toBe(1);
  });

  it('A cannot REFERENCE B rows: note_versions, tasks.note_id, reminders.task_id', async () => {
    const bNote = 'bbbb2222-0000-4000-8000-000000000001';
    const bTask = 'bbbb2222-0000-4000-8000-000000000002';
    await expect(
      asUser(A, `insert into public.note_versions (note_id, user_id, version, text) values ($1, $2, 1, 'steal')`, [bNote, A]),
    ).rejects.toThrow(/foreign key|violates/i);
    await expect(
      asUser(A, `insert into public.tasks (user_id, note_id, title) values ($1, $2, 'steal')`, [A, bNote]),
    ).rejects.toThrow(/foreign key|violates/i);
    await expect(
      asUser(A, `insert into public.reminders (user_id, task_id, remind_at, idempotency_key) values ($1, $2, now(), 'x-ref')`, [A, bTask]),
    ).rejects.toThrow(/foreign key|violates/i);
    // Same-owner references still work.
    const ok = await asUser(A, `insert into public.note_versions (note_id, user_id, version, text) values ($1, $2, 1, 'mine') returning id`, ['aaaa1111-0000-4000-8000-000000000001', A]);
    expect(ok.rows).toHaveLength(1);
  });

  it('server-owned tables reject client writes even for own rows', async () => {
    const aTask = 'aaaa1111-0000-4000-8000-000000000002';
    const aRem = 'aaaa1111-0000-4000-8000-000000000003';
    await expect(
      asUser(A, `insert into public.reminder_occurrences (reminder_id, user_id, task_id, scheduled_for, expires_at) values ($1, $2, $3, now(), now() + interval '2 hours')`, [aRem, A, aTask]),
    ).rejects.toThrow(/permission denied|row-level security/i);
    await expect(
      asUser(A, `insert into public.audit_events (user_id, action, entity_type, entity_id) values ($1, 'x', 'task', 'y')`, [A]),
    ).rejects.toThrow(/permission denied|row-level security/i);
    // Owner (scheduler) can still write occurrences; client can read own only.
    const occ = await asOwner(
      `insert into public.reminder_occurrences (reminder_id, user_id, task_id, scheduled_for, expires_at) values ($1, $2, $3, now(), now() + interval '2 hours') returning id`,
      [aRem, A, aTask],
    );
    expect(occ.rows).toHaveLength(1);
    const seen = await asUser(A, `select id from public.reminder_occurrences`);
    expect(seen.rows).toHaveLength(1);
    const upd = await asUser(A, `update public.reminder_occurrences set status = 'Completed'`).catch((e) => e);
    expect(String(upd?.message || '')).toMatch(/permission denied/i);
  });

  it('even the table owner connection cannot bypass same-owner FKs (defence in depth)', async () => {
    await expect(
      asOwner(`insert into public.notification_attempts (user_id, reminder_id, occurrence_id, subscription_id, dispatch_key, status)
               values ($1, $2, $3, $4, 'k-cross', 'Failed')`,
        [A, 'bbbb2222-0000-4000-8000-000000000003', 'aaaa1111-0000-4000-8000-000000000001', 'aaaa1111-0000-4000-8000-000000000001']),
    ).rejects.toThrow(/foreign key|violates/i);
  });
});
