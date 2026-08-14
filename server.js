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
    const entries = await loadEntries();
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
    const allEntries = await loadEntries();
    const entries = allEntries.filter(
      (e) => (e.worker || "").toLowerCase() === name.toLowerCase()
    );
    if (entries.length === 0) {
      return { content: [{ type: "text", text: `${name} ki koi entry nahi mili.` }] };
    }
    const total = entries.reduce((sum, e) => sum + (e.total ?? e.pieces * e.rate), 0);
    return {
      content: [{ type: "text", text: `${name} ka total payment: Rs. ${total} (${entries.length} entries)` }],
    };
  }
);

// 4. TOOL #3: Profit report
server.tool(
  "profit_report",
  "Sab items ka profit report do: item ki profitRate x pieces (settings se)",
  {},
  async () => {
    const entries = await loadEntries();
    const rates = await loadItemRates();
    const profitOf = (e) => (rates[e.item]?.profitRate ?? 0) * e.pieces;
    const lines = entries.map(
      (e) => `${e.item} (${e.worker}): ${rates[e.item]?.profitRate ?? 0} x ${e.pieces} = Rs. ${profitOf(e)}`
    );
    const totalProfit = entries.reduce((s, e) => s + profitOf(e), 0);
    lines.push(`\nTOTAL PROFIT: Rs. ${totalProfit}`);
    return { content: [{ type: "text", text: lines.join("\n") }] };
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