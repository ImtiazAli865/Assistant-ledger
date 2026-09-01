import type { DocumentReference } from "firebase-admin/firestore";
import { getDb } from "./firestore";

export type Entry = {
  worker: string;
  item: string;
  pieces: number;
  rate: number;
  total?: number;
  date: string;
  createdAt: number;
};

export type Payment = {
  worker: string;
  amount: number;
};

type ItemRates = Record<string, { workerRate?: number; profitRate?: number }>;

// workerLedger collection ke andar ek hi user doc hai (uid dynamic ho sakta hai),
// isliye pehla doc dhoond kar cache kar lete hain
let cachedUserRef: DocumentReference | null = null;

async function getUserRef(): Promise<DocumentReference> {
  if (cachedUserRef) return cachedUserRef;
  const db = getDb();
  const docs = await db.collection("workerLedger").listDocuments();
  if (docs.length === 0) {
    throw new Error("workerLedger collection mein koi user data nahi mila.");
  }
  cachedUserRef = docs[0];
  return cachedUserRef;
}

// Firestore reads are billed per document, and entries/payments get fetched
// by several call sites per request (e.g. the chat route's total_payment case
// reads both in parallel via totalPayment() + loadBalanceRows()) and on every
// /api/stats + /api/workers poll. A short TTL cache — long enough to collapse
// those redundant reads, short enough that add_payment's invalidation below
// is the common way stale data actually gets fixed — cuts read volume without
// giving up near-real-time data.
const CACHE_TTL_MS = 20_000;

let entriesCache: { data: Entry[]; expiresAt: number } | null = null;
let paymentsCache: { data: Payment[]; expiresAt: number } | null = null;

async function loadEntries(): Promise<Entry[]> {
  if (entriesCache && entriesCache.expiresAt > Date.now()) {
    return entriesCache.data;
  }
  const userRef = await getUserRef();
  const snap = await userRef.collection("entries").get();
  const data = snap.docs.map((d) => d.data() as Entry);
  entriesCache = { data, expiresAt: Date.now() + CACHE_TTL_MS };
  return data;
}

async function loadItemRates(): Promise<ItemRates> {
  const userRef = await getUserRef();
  const doc = await userRef.collection("settings").doc("items").get();
  return doc.exists ? ((doc.data()?.rates as ItemRates) ?? {}) : {};
}

async function loadPayments(): Promise<Payment[]> {
  if (paymentsCache && paymentsCache.expiresAt > Date.now()) {
    return paymentsCache.data;
  }
  const userRef = await getUserRef();
  const snap = await userRef.collection("payments").get();
  const data = snap.docs.map((d) => d.data() as Payment);
  paymentsCache = { data, expiresAt: Date.now() + CACHE_TTL_MS };
  return data;
}

export async function listWorkers(): Promise<Entry[]> {
  return loadEntries();
}

export async function totalPayment(name: string): Promise<string> {
  const allEntries = await loadEntries();
  const entries = allEntries.filter((e) => (e.worker || "").toLowerCase() === name.toLowerCase());
  if (entries.length === 0) {
    return `${name} ki koi entry nahi mili.`;
  }
  const total = entries.reduce((sum, e) => sum + (e.total ?? e.pieces * e.rate), 0);
  return `${name} ka total payment: Rs. ${total} (${entries.length} entries)`;
}

export async function profitReport(): Promise<string> {
  const entries = await loadEntries();
  const rates = await loadItemRates();
  const profitOf = (e: Entry) => (rates[e.item]?.profitRate ?? 0) * e.pieces;
  const lines = entries.map(
    (e) => `${e.item} (${e.worker}): ${rates[e.item]?.profitRate ?? 0} x ${e.pieces} = Rs. ${profitOf(e)}`
  );
  const totalProfit = entries.reduce((s, e) => s + profitOf(e), 0);
  lines.push(`\nTOTAL PROFIT: Rs. ${totalProfit}`);
  return lines.join("\n");
}

export async function addPayment(input: {
  name: string;
  item: string;
  pieces: number;
  rate: number;
  date?: string;
}): Promise<string> {
  const { name, item, pieces, rate, date } = input;
  const userRef = await getUserRef();
  const finalDate = date || new Date().toISOString().slice(0, 10);
  const total = pieces * rate;
  const entry = {
    worker: name,
    item,
    pieces,
    rate,
    total,
    date: finalDate,
    createdAt: Date.now(),
  };
  const docRef = await userRef.collection("entries").add(entry);
  entriesCache = null;
  return `Nayi entry add ho gayi: ${name} - ${item}, ${pieces} pieces x Rs.${rate} = Rs.${total} (date: ${finalDate}, doc id: ${docRef.id})`;
}

export type BalanceRow = { worker: string; work: number; paid: number; balance: number };

export async function loadBalanceRows(): Promise<BalanceRow[]> {
  const [entries, payments] = await Promise.all([loadEntries(), loadPayments()]);

  const workByWorker = new Map<string, number>();
  for (const e of entries) {
    const key = e.worker || "";
    const total = e.total ?? e.pieces * e.rate;
    workByWorker.set(key, (workByWorker.get(key) || 0) + total);
  }

  const paidByWorker = new Map<string, number>();
  for (const p of payments) {
    const key = p.worker || "";
    paidByWorker.set(key, (paidByWorker.get(key) || 0) + (Number(p.amount) || 0));
  }

  const workers = [...new Set([...workByWorker.keys(), ...paidByWorker.keys()])].sort();
  return workers.map((w) => {
    const work = workByWorker.get(w) || 0;
    const paid = paidByWorker.get(w) || 0;
    return { worker: w, work, paid, balance: work - paid };
  });
}

export async function getBalance(): Promise<string> {
  const rows = await loadBalanceRows();
  const lines = rows.map(
    (r) => `${r.worker}: kaam Rs. ${r.work} - paid Rs. ${r.paid} = balance Rs. ${r.balance}`
  );
  return lines.join("\n");
}

export type LedgerStats = {
  entriesCount: number;
  unpaidBalance: number;
  totalPaid: number;
  workersCount: number;
};

export type WorkerSummary = {
  worker: string;
  entries: number;
  earned: number;
  status: "paid" | "pending";
};

// Top-N workers by total earned (work value), for the live data table —
// a separate read from getStats() below since it needs per-worker entry
// counts, not just the aggregate totals.
export async function getTopWorkers(limit = 8): Promise<WorkerSummary[]> {
  const [entries, payments] = await Promise.all([loadEntries(), loadPayments()]);

  const earnedByWorker = new Map<string, number>();
  const entriesCountByWorker = new Map<string, number>();
  for (const e of entries) {
    const key = e.worker || "";
    const total = e.total ?? e.pieces * e.rate;
    earnedByWorker.set(key, (earnedByWorker.get(key) || 0) + total);
    entriesCountByWorker.set(key, (entriesCountByWorker.get(key) || 0) + 1);
  }

  const paidByWorker = new Map<string, number>();
  for (const p of payments) {
    const key = p.worker || "";
    paidByWorker.set(key, (paidByWorker.get(key) || 0) + (Number(p.amount) || 0));
  }

  const workers = [...new Set([...earnedByWorker.keys(), ...paidByWorker.keys()])];
  return workers
    .map((w) => {
      const earned = earnedByWorker.get(w) || 0;
      const paid = paidByWorker.get(w) || 0;
      return {
        worker: w,
        entries: entriesCountByWorker.get(w) || 0,
        earned,
        status: (paid >= earned ? "paid" : "pending") as WorkerSummary["status"],
      };
    })
    .sort((a, b) => b.earned - a.earned)
    .slice(0, limit);
}

// Single-pass stats for the hub cards (Ledger/Balance/Payments/Reports),
// computed from one entries+payments read rather than reusing the
// per-worker helpers above (which would each re-fetch the same collections).
export async function getStats(): Promise<LedgerStats> {
  const [entries, payments] = await Promise.all([loadEntries(), loadPayments()]);

  const workByWorker = new Map<string, number>();
  for (const e of entries) {
    const key = e.worker || "";
    const total = e.total ?? e.pieces * e.rate;
    workByWorker.set(key, (workByWorker.get(key) || 0) + total);
  }

  const paidByWorker = new Map<string, number>();
  let totalPaid = 0;
  for (const p of payments) {
    const key = p.worker || "";
    const amount = Number(p.amount) || 0;
    paidByWorker.set(key, (paidByWorker.get(key) || 0) + amount);
    totalPaid += amount;
  }

  const workers = new Set([...workByWorker.keys(), ...paidByWorker.keys()]);
  let unpaidBalance = 0;
  for (const w of workers) {
    unpaidBalance += (workByWorker.get(w) || 0) - (paidByWorker.get(w) || 0);
  }

  return {
    entriesCount: entries.length,
    unpaidBalance,
    totalPaid,
    workersCount: workers.size,
  };
}
