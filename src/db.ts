import { DatabaseSync } from "node:sqlite";

const db = new DatabaseSync(process.env.DB_PATH ?? "split.db");
db.exec("PRAGMA journal_mode = WAL;");

db.exec(`
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  currency TEXT NOT NULL DEFAULT 'EUR',
  created_by TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS members (
  group_id INTEGER NOT NULL REFERENCES groups(id),
  user_id TEXT NOT NULL,            -- X-Poke-User-Id
  display_name TEXT NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
CREATE TABLE IF NOT EXISTS expenses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id INTEGER NOT NULL REFERENCES groups(id),
  description TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  paid_by TEXT NOT NULL,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE IF NOT EXISTS splits (
  expense_id INTEGER NOT NULL REFERENCES expenses(id),
  user_id TEXT NOT NULL,
  share_cents INTEGER NOT NULL,
  PRIMARY KEY (expense_id, user_id)
);
`);

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L

export function newCode(len = 6): string {
  let c = "";
  for (let i = 0; i < len; i++)
    c += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  return c;
}

export interface Group { id: number; code: string; name: string; currency: string; }
export interface Member { user_id: string; display_name: string; }

export function createGroup(name: string, currency: string, userId: string, displayName: string): Group {
  const code = newCode();
  const info = db
    .prepare("INSERT INTO groups (code, name, currency, created_by) VALUES (?, ?, ?, ?)")
    .run(code, name, currency.toUpperCase(), userId);
  const id = Number(info.lastInsertRowid);
  joinGroup(code, userId, displayName);
  return { id, code, name, currency: currency.toUpperCase() };
}

export function getGroup(code: string): Group | undefined {
  return db.prepare("SELECT id, code, name, currency FROM groups WHERE code = ?")
    .get(code.toUpperCase()) as Group | undefined;
}

export function joinGroup(code: string, userId: string, displayName: string): Group {
  const g = getGroup(code);
  if (!g) throw new Error(`No group with code ${code}.`);
  db.prepare(
    `INSERT INTO members (group_id, user_id, display_name) VALUES (?, ?, ?)
     ON CONFLICT(group_id, user_id) DO UPDATE SET display_name = excluded.display_name`
  ).run(g.id, userId, displayName);
  return g;
}

export function members(groupId: number): Member[] {
  return db.prepare("SELECT user_id, display_name FROM members WHERE group_id = ?")
    .all(groupId) as unknown as Member[];
}

export function requireMembership(code: string, userId: string): Group {
  const g = getGroup(code);
  if (!g) throw new Error(`No group with code ${code}.`);
  const m = db.prepare("SELECT 1 FROM members WHERE group_id = ? AND user_id = ?").get(g.id, userId);
  if (!m) throw new Error(`You're not a member of "${g.name}". Join first with code ${g.code}.`);
  return g;
}

export function groupsForUser(userId: string): (Group & { member_count: number })[] {
  return db.prepare(
    `SELECT g.id, g.code, g.name, g.currency,
            (SELECT COUNT(*) FROM members m2 WHERE m2.group_id = g.id) AS member_count
     FROM groups g JOIN members m ON m.group_id = g.id
     WHERE m.user_id = ?`
  ).all(userId) as any;
}

/** Split amount equally, distributing remainder cents deterministically. */
export function equalShares(amountCents: number, userIds: string[]): Map<string, number> {
  const base = Math.floor(amountCents / userIds.length);
  let remainder = amountCents - base * userIds.length;
  const out = new Map<string, number>();
  for (const id of [...userIds].sort()) {
    out.set(id, base + (remainder > 0 ? 1 : 0));
    if (remainder > 0) remainder--;
  }
  return out;
}

export function addExpense(
  groupId: number, description: string, amountCents: number,
  paidBy: string, shares: Map<string, number>
): number {
  db.exec("BEGIN");
  try {
    const info = db.prepare(
      "INSERT INTO expenses (group_id, description, amount_cents, paid_by) VALUES (?, ?, ?, ?)"
    ).run(groupId, description, amountCents, paidBy);
    const expenseId = Number(info.lastInsertRowid);
    const ins = db.prepare("INSERT INTO splits (expense_id, user_id, share_cents) VALUES (?, ?, ?)");
    for (const [uid, cents] of shares) ins.run(expenseId, uid, cents);
    db.exec("COMMIT");
    return expenseId;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

export function listExpenses(groupId: number, limit = 20) {
  return db.prepare(
    `SELECT e.id, e.description, e.amount_cents, e.created_at, m.display_name AS paid_by_name
     FROM expenses e JOIN members m ON m.group_id = e.group_id AND m.user_id = e.paid_by
     WHERE e.group_id = ? ORDER BY e.id DESC LIMIT ?`
  ).all(groupId, limit) as any[];
}

/** Net balance per user: positive = is owed money, negative = owes. */
export function netBalances(groupId: number): Map<string, number> {
  const net = new Map<string, number>();
  for (const m of members(groupId)) net.set(m.user_id, 0);
  const paid = db.prepare(
    "SELECT paid_by AS uid, SUM(amount_cents) AS total FROM expenses WHERE group_id = ? GROUP BY paid_by"
  ).all(groupId) as { uid: string; total: number }[];
  for (const p of paid) net.set(p.uid, (net.get(p.uid) ?? 0) + p.total);
  const owed = db.prepare(
    `SELECT s.user_id AS uid, SUM(s.share_cents) AS total
     FROM splits s JOIN expenses e ON e.id = s.expense_id
     WHERE e.group_id = ? GROUP BY s.user_id`
  ).all(groupId) as { uid: string; total: number }[];
  for (const o of owed) net.set(o.uid, (net.get(o.uid) ?? 0) - o.total);
  return net;
}

/** Greedy debt simplification: minimal-ish list of transfers to settle. */
export function settlementPlan(groupId: number): { from: string; to: string; cents: number }[] {
  const net = netBalances(groupId);
  const debtors = [...net].filter(([, v]) => v < 0).map(([u, v]) => ({ u, v: -v }))
    .sort((a, b) => b.v - a.v);
  const creditors = [...net].filter(([, v]) => v > 0).map(([u, v]) => ({ u, v }))
    .sort((a, b) => b.v - a.v);
  const plan: { from: string; to: string; cents: number }[] = [];
  let i = 0, j = 0;
  while (i < debtors.length && j < creditors.length) {
    const pay = Math.min(debtors[i].v, creditors[j].v);
    if (pay > 0) plan.push({ from: debtors[i].u, to: creditors[j].u, cents: pay });
    debtors[i].v -= pay;
    creditors[j].v -= pay;
    if (debtors[i].v === 0) i++;
    if (creditors[j].v === 0) j++;
  }
  return plan;
}

export function nameOf(groupId: number, userId: string): string {
  const r = db.prepare("SELECT display_name FROM members WHERE group_id = ? AND user_id = ?")
    .get(groupId, userId) as { display_name: string } | undefined;
  return r?.display_name ?? "Unknown";
}

export default db;
