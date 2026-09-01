import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync } from "fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

// Firebase Admin connect karo my-ledger.json service account se
const serviceAccount = JSON.parse(
  readFileSync(new URL("./my-ledger.json", import.meta.url), "utf8")
);
initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();

// workerLedger collection ke andar ek hi user doc hai (uid dynamic ho sakta hai),
// isliye pehla doc dhoond kar cache kar lete hain
let cachedUserRef = null;
async function getUserRef() {
  if (cachedUserRef) return cachedUserRef;
  const docs = await db.collection("workerLedger").listDocuments();
  if (docs.length === 0) {
    throw new Error("workerLedger collection mein koi user data nahi mila.");
  }
  cachedUserRef = docs[0];
  return cachedUserRef;
}

// Sab worker entries Firestore se load karo
async function loadEntries() {
  const userRef = await getUserRef();
  const snap = await userRef.collection("entries").get();
  return snap.docs.map((d) => d.data());
}

// Item-wise rates (workerRate, profitRate) settings se load karo
async function loadItemRates() {
  const userRef = await getUserRef();
  const doc = await userRef.collection("settings").doc("items").get();
  return doc.exists ? doc.data().rates || {} : {};
}

// Sab worker payments Firestore se load karo
async function loadPayments() {
  const userRef = await getUserRef();
  const snap = await userRef.collection("payments").get();
  return snap.docs.map((d) => d.data());
}

// --- Simple in-memory cache (list_workers, profit_report, total_payment ke liye) ---
// TTL 75 second (60-90s ke beech). Koi bhi write operation (add_payment) is cache ko
// turant invalidate kar deta hai taake stale data kabhi na dikhe.
const CACHE_TTL_MS = 75 * 1000;
const cacheStore = new Map(); // key -> { data, expiresAt }

function getCached(key) {
  const hit = cacheStore.get(key);
  if (!hit || hit.expiresAt < Date.now()) {
    if (hit) cacheStore.delete(key); // expired entry, saaf kar do
    console.error(`[CACHE MISS] ${key} - Firestore se fetch ho raha hai`);
    return undefined;
  }
  console.error(`[CACHE HIT] ${key} - Firestore read bach gaya`);
  return hit.data;
}

function setCached(key, data) {
  cacheStore.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
}

function invalidateCache() {
  const size = cacheStore.size;
  cacheStore.clear();
  console.error(`[CACHE INVALIDATE] ${size} entries clear kar diye (write operation ke baad)`);
}

// 1. Server banao - naam aur version do
const server = new McpServer({
  name: "ledger-mcp",
  version: "1.0.0",
});

// 2. TOOL #1: Sab workers ki list
server.tool(
  "list_workers",
  "MA Textile ke sab workers aur unki entries ki list do",
  {},
  async () => {
    const cacheKey = "list_workers";
    let entries = getCached(cacheKey);
    if (entries === undefined) {
      entries = await loadEntries();
      setCached(cacheKey, entries);
    }
    return {
      content: [{ type: "text", text: JSON.stringify(entries, null, 2) }],
    };
  }
);

// 3. TOOL #2: Kisi worker ka total payment
server.tool(
  "total_payment",
  "Ek worker ka total payment nikalo (pieces x rate ka sum)",
  { name: z.string().describe("Worker ka naam, jaise Sohail") },
  async ({ name }) => {
    const cacheKey = `total_payment:${name.toLowerCase()}`;
    let result = getCached(cacheKey);
    if (result === undefined) {
      const allEntries = await loadEntries();
      const entries = allEntries.filter(
        (e) => (e.worker || "").toLowerCase() === name.toLowerCase()
      );
      if (entries.length === 0) {
        result = { text: `${name} ki koi entry nahi mili.` };
      } else {
        const total = entries.reduce((sum, e) => sum + (e.total ?? e.pieces * e.rate), 0);
        result = { text: `${name} ka total payment: Rs. ${total} (${entries.length} entries)` };
      }
      setCached(cacheKey, result);
    }
    return { content: [{ type: "text", text: result.text }] };
  }
);

// 4. TOOL #3: Profit report
server.tool(
  "profit_report",
  "Sab items ka profit report do: item ki profitRate x pieces (settings se)",
  {},
  async () => {
    const cacheKey = "profit_report";
    let text = getCached(cacheKey);
    if (text === undefined) {
      const entries = await loadEntries();
      const rates = await loadItemRates();
      const profitOf = (e) => (rates[e.item]?.profitRate ?? 0) * e.pieces;
      const lines = entries.map(
        (e) => `${e.item} (${e.worker}): ${rates[e.item]?.profitRate ?? 0} x ${e.pieces} = Rs. ${profitOf(e)}`
      );
      const totalProfit = entries.reduce((s, e) => s + profitOf(e), 0);
      lines.push(`\nTOTAL PROFIT: Rs. ${totalProfit}`);
      text = lines.join("\n");
      setCached(cacheKey, text);
    }
    return { content: [{ type: "text", text }] };
  }
);

// 5. TOOL #4: Nayi entry add karo
server.tool(
  "add_payment",
  "Ek naya worker entry (item, pieces, rate) Firestore mein add karo",
  {
    name: z.string().describe("Worker ka naam, jaise Sohail"),
    item: z.string().describe("Item ka naam, jaise '4 pack'"),
    pieces: z.number().describe("Kitne pieces bane"),
    rate: z.number().describe("Per piece rate"),
    date: z
      .string()
      .optional()
      .describe("Entry ki date YYYY-MM-DD format mein, na do to aaj ki date lag jayegi"),
  },
  async ({ name, item, pieces, rate, date }) => {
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
    invalidateCache();
    return {
      content: [
        {
          type: "text",
          text: `Nayi entry add ho gayi: ${name} - ${item}, ${pieces} pieces x Rs.${rate} = Rs.${total} (date: ${finalDate}, doc id: ${docRef.id})`,
        },
      ],
    };
  }
);

// 6. TOOL #5: Sab workers ka balance (total kaam - total paid)
server.tool(
  "get_balance",
  "Sab workers ka balance nikalo (total kaam minus total paid amount)",
  {},
  async () => {
    const [entries, payments] = await Promise.all([loadEntries(), loadPayments()]);

    const workByWorker = new Map();
    for (const e of entries) {
      const key = e.worker || "";
      const total = e.total ?? e.pieces * e.rate;
      workByWorker.set(key, (workByWorker.get(key) || 0) + total);
    }

    const paidByWorker = new Map();
    for (const p of payments) {
      const key = p.worker || "";
      paidByWorker.set(key, (paidByWorker.get(key) || 0) + (Number(p.amount) || 0));
    }

    const workers = [...new Set([...workByWorker.keys(), ...paidByWorker.keys()])].sort();
    const lines = workers.map((w) => {
      const work = workByWorker.get(w) || 0;
      const paid = paidByWorker.get(w) || 0;
      return `${w}: kaam Rs. ${work} - paid Rs. ${paid} = balance Rs. ${work - paid}`;
    });

    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);

// 7. Server ko chalao
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("Ledger MCP server chal raha hai...");