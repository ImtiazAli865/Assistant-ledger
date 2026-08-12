import "dotenv/config";
import { readFileSync, existsSync, mkdirSync, createWriteStream } from "fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import PDFDocument from "pdfkit";
import pkg from "whatsapp-web.js";
const { Client, LocalAuth, MessageMedia } = pkg;

const TARGET_NUMBER = process.env.WHATSAPP_TARGET || ""; // e.g. "923001234567"
if (!TARGET_NUMBER) {
  console.error("WHATSAPP_TARGET missing. Set it in .env, e.g. WHATSAPP_TARGET=923001234567");
  process.exit(1);
}

const serviceAccount = JSON.parse(
  readFileSync(new URL("../my-ledger.json", import.meta.url), "utf8")
);
initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();

function today() {
  return new Date().toISOString().slice(0, 10);
}

async function loadTodayEntries() {
  const userDocs = await db.collection("workerLedger").listDocuments();
  if (userDocs.length === 0) throw new Error("workerLedger collection mein koi user data nahi mila.");
  const snap = await userDocs[0].collection("entries").where("date", "==", today()).get();
  return snap.docs.map((d) => d.data());
}

function buildPdf(entries, filePath) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40 });
    const stream = doc.pipe(createWriteStream(filePath));

    doc.fontSize(18).text("MA Textile - Daily Worker Ledger", { align: "center" });
    doc.fontSize(11).text(today(), { align: "center" });
    doc.moveDown(1.5);

    if (entries.length === 0) {
      doc.fontSize(12).text("Aaj koi entry nahi hui.");
    } else {
      const colX = { worker: 40, item: 160, pieces: 300, rate: 360, total: 430 };
      const headerY = doc.y;
      doc.fontSize(10).font("Helvetica-Bold");
      doc.text("Worker", colX.worker, headerY);
      doc.text("Item", colX.item, headerY);
      doc.text("Pieces", colX.pieces, headerY);
      doc.text("Rate", colX.rate, headerY);
      doc.text("Total", colX.total, headerY);
      doc.moveDown(0.5);
      doc.font("Helvetica");
      doc.moveTo(40, doc.y).lineTo(520, doc.y).stroke();
      doc.moveDown(0.3);

      let grandTotal = 0;
      for (const e of entries) {
        const total = e.total ?? e.pieces * e.rate;
        grandTotal += total;
        const rowY = doc.y;
        doc.text(String(e.worker || ""), colX.worker, rowY, { width: 110 });
        doc.text(String(e.item || ""), colX.item, rowY, { width: 130 });
        doc.text(String(e.pieces ?? ""), colX.pieces, rowY, { width: 50 });
        doc.text(String(e.rate ?? ""), colX.rate, rowY, { width: 60 });
        doc.text(String(total), colX.total, rowY, { width: 80 });
        doc.moveDown(0.6);
      }

      doc.moveDown(0.5);
      doc.moveTo(40, doc.y).lineTo(520, doc.y).stroke();
      doc.moveDown(0.5);
      doc.font("Helvetica-Bold").text(`Grand Total: Rs. ${grandTotal}`, colX.total - 100);
      doc.font("Helvetica").moveDown(0.5);
      doc.fontSize(9).fillColor("gray").text(`Total entries: ${entries.length}`, 40);
    }

    doc.end();
    stream.on("finish", resolve);
    stream.on("error", reject);
  });
}

async function main() {
  const entries = await loadTodayEntries();
  console.log(`Aaj (${today()}) ki ${entries.length} entries mili.`);

  const outDir = new URL("../reports/", import.meta.url);
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  const pdfPath = new URL(`ledger-${today()}.pdf`, outDir);

  await buildPdf(entries, pdfPath);
  console.log(`PDF ban gaya: ${pdfPath.pathname.slice(1)}`);

  const client = new Client({
    authStrategy: new LocalAuth({ dataPath: new URL("../.wwebjs_auth/", import.meta.url).pathname.slice(1) }),
    puppeteer: { headless: true },
  });

  client.on("qr", (qr) => {
    console.log("\nWhatsApp se link karne ke liye ye QR scan karo (WhatsApp > Linked Devices):\n");
    import("qrcode-terminal").then(({ default: qrcode }) => qrcode.generate(qr, { small: true }));
  });

  client.on("ready", async () => {
    try {
      const media = MessageMedia.fromFilePath(pdfPath.pathname.slice(1));
      const chatId = `${TARGET_NUMBER}@c.us`;
      const caption =
        entries.length === 0
          ? `MA Textile - ${today()}: aaj koi entry nahi hui.`
          : `MA Textile Daily Ledger - ${today()} (${entries.length} entries)`;
      await client.sendMessage(chatId, media, { caption });
      console.log(`WhatsApp par bhej diya: ${TARGET_NUMBER}`);
    } catch (err) {
      console.error("WhatsApp send failed:", err);
    } finally {
      await client.destroy();
      process.exit(0);
    }
  });

  client.on("auth_failure", (msg) => {
    console.error("WhatsApp auth failed:", msg);
    process.exit(1);
  });

  await client.initialize();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
