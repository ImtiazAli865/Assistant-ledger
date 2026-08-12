import "dotenv/config";
import { readFileSync } from "fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";

const { NOTION_TOKEN, NOTION_DATABASE_ID } = process.env;
if (!NOTION_TOKEN || !NOTION_DATABASE_ID) {
  console.error("NOTION_TOKEN / NOTION_DATABASE_ID missing from .env");
  process.exit(1);
}

const serviceAccount = JSON.parse(
  readFileSync(new URL("../my-ledger.json", import.meta.url), "utf8")
);
initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();

async function loadEntries() {
  const userDocs = await db.collection("workerLedger").listDocuments();
  if (userDocs.length === 0) throw new Error("workerLedger collection mein koi user data nahi mila.");
  const snap = await userDocs[0].collection("entries").get();
  return snap.docs.map((d) => d.data());
}

const NOTION_HEADERS = {
  Authorization: `Bearer ${NOTION_TOKEN}`,
  "Notion-Version": "2022-06-28",
  "Content-Type": "application/json",
};

async function alreadySynced(entry) {
  const res = await fetch(`https://api.notion.com/v1/databases/${NOTION_DATABASE_ID}/query`, {
    method: "POST",
    headers: NOTION_HEADERS,
    body: JSON.stringify({
      filter: {
        and: [
          { property: "Worker", rich_text: { equals: entry.worker || "" } },
          { property: "Item", rich_text: { equals: entry.item || "" } },
          { property: "Date", rich_text: { equals: entry.date || "" } },
          { property: "Pieces", number: { equals: entry.pieces ?? 0 } },
          { property: "Rate", number: { equals: entry.rate ?? 0 } },
        ],
      },
      page_size: 1,
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Notion query failed: ${JSON.stringify(data)}`);
  return data.results.length > 0;
}

async function createPage(entry) {
  const total = entry.total ?? entry.pieces * entry.rate;
  const title = `${entry.worker} - ${entry.item} (${entry.date})`;
  const res = await fetch("https://api.notion.com/v1/pages", {
    method: "POST",
    headers: NOTION_HEADERS,
    body: JSON.stringify({
      parent: { database_id: NOTION_DATABASE_ID },
      properties: {
        Name: { title: [{ text: { content: title } }] },
        Worker: { rich_text: [{ text: { content: entry.worker || "" } }] },
        Item: { rich_text: [{ text: { content: entry.item || "" } }] },
        Date: { rich_text: [{ text: { content: entry.date || "" } }] },
        Pieces: { number: entry.pieces ?? 0 },
        Rate: { number: entry.rate ?? 0 },
        Total: { number: total },
      },
    }),
  });
  const data = await res.json();
  if (!res.ok) throw new Error(`Notion create failed: ${JSON.stringify(data)}`);
}

async function main() {
  const entries = await loadEntries();
  console.log(`Firestore se ${entries.length} entries mili.`);

  let created = 0;
  let skipped = 0;
  for (const entry of entries) {
    if (await alreadySynced(entry)) {
      skipped++;
      continue;
    }
    await createPage(entry);
    created++;
    console.log(`+ ${entry.worker} - ${entry.item} (${entry.date})`);
  }

  console.log(`\nDone. Created: ${created}, Skipped (already synced): ${skipped}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
