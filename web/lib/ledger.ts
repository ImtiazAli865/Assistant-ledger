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

async function loadEntries(): Promise<Entry[]> {
  const userRef = await getUserRef();
  const snap = await userRef.collection("entries").get();
  return snap.docs.map((d) => d.data() as Entry);
}

async function loadItemRates(): Promise<ItemRates> {
  const userRef = await getUserRef();
  const doc = await userRef.collection("settings").doc("items").get();
  return doc.exists ? ((doc.data()?.rates as ItemRates) ?? {}) : {};
}

async function loadPayments(): Promise<Payment[]> {
  const userRef = await getUserRef();
  const snap = await userRef.collection("payments").get();
  return snap.docs.map((d) => d.data() as Payment);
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
