import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync } from "fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

// Connect to Firebase Admin using the my-ledger.json service account
const serviceAccount = JSON.parse(
  readFileSync(new URL("./my-ledger.json", import.meta.url), "utf8")
);
initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();

// There is only one user doc inside the workerLedger collection (the uid can
// be dynamic), so we find the first doc and cache it
let cachedUserRef = null;
async function getUserRef() {
  if (cachedUserRef) return cachedUserRef;
  const docs = await db.collection("workerLedger").listDocuments();
  if (docs.length === 0) {
    throw new Error("No user data found in the workerLedger collection.");
  }
  cachedUserRef = docs[0];
  return cachedUserRef;
}

// Load all worker entries from Firestore
async function loadEntries() {
  const userRef = await getUserRef();
  const snap = await userRef.collection("entries").get();
  return snap.docs.map((d) => d.data());
}

// Load item-wise rates (workerRate, profitRate) from settings
async function loadItemRates() {
  const userRef = await getUserRef();
  const doc = await userRef.collection("settings").doc("items").get();
  return doc.exists ? doc.data().rates || {} : {};
}

// Load all worker payments from Firestore
async function loadPayments() {
  const userRef = await getUserRef();
  const snap = await userRef.collection("payments").get();
  return snap.docs.map((d) => d.data());
}

// --- Simple in-memory cache (for list_workers, profit_report, total_payment) ---
// TTL is 75 seconds (between 60-90s). Any write operation (add_payment)
// invalidates this cache immediately so stale data is never shown.
const CACHE_TTL_MS = 75 * 1000;
const cacheStore = new Map(); // key -> { data, expiresAt }

function getCached(key) {
  const hit = cacheStore.get(key);
  if (!hit || hit.expiresAt < Date.now()) {
    if (hit) cacheStore.delete(key); // expired entry, clear it out
    console.error(`[CACHE MISS] ${key} - fetching from Firestore`);
    return undefined;
  }
  console.error(`[CACHE HIT] ${key} - saved a Firestore read`);
  return hit.data;
}

function setCached(key, data) {
  cacheStore.set(key, { data, expiresAt: Date.now() + CACHE_TTL_MS });
}

function invalidateCache() {
  const size = cacheStore.size;
  cacheStore.clear();
  console.error(`[CACHE INVALIDATE] cleared ${size} entries (after a write operation)`);
}

// 1. Create the server - give it a name and version
const server = new McpServer({
  name: "ledger-mcp",
  version: "1.0.0",
});

// 2. TOOL #1: List of all workers
server.tool(
  "list_workers",
  "Give the list of all MA Textile workers and their entries",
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

// 3. TOOL #2: Total payment for a worker
server.tool(
  "total_payment",
  "Calculate a worker's total payment (sum of pieces x rate)",
  { name: z.string().describe("Worker's name, e.g. Sohail") },
  async ({ name }) => {
    const cacheKey = `total_payment:${name.toLowerCase()}`;
    let result = getCached(cacheKey);
    if (result === undefined) {
      const allEntries = await loadEntries();
      const entries = allEntries.filter(
        (e) => (e.worker || "").toLowerCase() === name.toLowerCase()
      );
      if (entries.length === 0) {
        result = { text: `No entries found for ${name}.` };
      } else {
        const total = entries.reduce((sum, e) => sum + (e.total ?? e.pieces * e.rate), 0);
        result = { text: `${name}'s total payment: Rs. ${total} (${entries.length} entries)` };
      }
      setCached(cacheKey, result);
    }
    return { content: [{ type: "text", text: result.text }] };
  }
);

// 4. TOOL #3: Profit report
server.tool(
  "profit_report",
  "Give a profit report for all items: item's profitRate x pieces (from settings)",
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

// 5. TOOL #4: Add a new entry
server.tool(
  "add_payment",
  "Add a new worker entry (item, pieces, rate) to Firestore",
  {
    name: z.string().describe("Worker's name, e.g. Sohail"),
    item: z.string().describe("Item name, e.g. '4 pack'"),
    pieces: z.number().describe("Number of pieces made"),
    rate: z.number().describe("Per piece rate"),
    date: z
      .string()
      .optional()
      .describe("Entry date in YYYY-MM-DD format; defaults to today's date if omitted"),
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
          text: `New entry added: ${name} - ${item}, ${pieces} pieces x Rs.${rate} = Rs.${total} (date: ${finalDate}, doc id: ${docRef.id})`,
        },
      ],
    };
  }
);

// 6. TOOL #5: All workers' balance (total work - total paid)
server.tool(
  "get_balance",
  "Calculate all workers' balance (total work minus total paid amount)",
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
      return `${w}: work Rs. ${work} - paid Rs. ${paid} = balance Rs. ${work - paid}`;
    });

    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);

// 7. Run the server
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("Ledger MCP server is running...");