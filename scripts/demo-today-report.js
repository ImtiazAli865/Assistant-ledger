import "dotenv/config";
import { readFileSync, existsSync, mkdirSync, createWriteStream } from "fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import PDFDocument from "pdfkit";
import makeWASocket, { useMultiFileAuthState, DisconnectReason } from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import pino from "pino";

// Demo target requested explicitly for this run (overrides WHATSAPP_TARGET in .env).
const TARGET_NUMBER = process.env.DEMO_WHATSAPP_TARGET || "923132953401";

const serviceAccount = JSON.parse(
  readFileSync(new URL("../my-ledger.json", import.meta.url), "utf8")
);
initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();

function money(n) {
  return Number(n).toLocaleString("en-PK");
}

async function loadLatestDayEntries() {
  const userDocs = await db.collection("workerLedger").listDocuments();
  if (userDocs.length === 0) throw new Error("workerLedger collection mein koi user data nahi mila.");
  const userRef = userDocs[0];

  const snap = await userRef.collection("entries").get();
  const all = snap.docs.map((d) => d.data());
  if (all.length === 0) throw new Error("Koi entries nahi mili.");

  const latestDate = all.reduce((max, e) => (e.date > max ? e.date : max), all[0].date);
  const entries = all.filter((e) => e.date === latestDate);
  return { latestDate, entries };
}

function summarize(entries) {
  const byWorker = new Map();
  for (const e of entries) {
    const key = e.worker || "";
    const total = e.total ?? e.pieces * e.rate;
    const prev = byWorker.get(key) || { worker: key, pieces: 0, amount: 0, items: [] };
    prev.pieces += Number(e.pieces) || 0;
    prev.amount += total;
    prev.items.push(e.item);
    byWorker.set(key, prev);
  }
  const rows = [...byWorker.values()].sort((a, b) => b.amount - a.amount);
  const totalPieces = rows.reduce((s, r) => s + r.pieces, 0);
  const totalAmount = rows.reduce((s, r) => s + r.amount, 0);
  const topWorker = rows[0];
  return { rows, totalWorkers: rows.length, totalPieces, totalAmount, topWorker };
}

function buildPdf(reportDate, summary, filePath) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: "A4" });
    const stream = doc.pipe(createWriteStream(filePath));

    doc.fontSize(22).font("Helvetica-Bold").text("MA Textile", { align: "center" });
    doc.fontSize(10).font("Helvetica").fillColor("gray")
      .text("Worker Production & Earnings Report", { align: "center" });
    doc.fillColor("black");
    doc.moveDown(0.3);
    const now = new Date();
    doc.fontSize(10).text(
      `Report Date: ${reportDate}    |    Generated: ${now.toLocaleString("en-PK")}`,
      { align: "center" }
    );
    doc.moveDown(1);
    doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke();
    doc.moveDown(1);

    doc.fontSize(12).font("Helvetica-Bold").text("Summary");
    doc.font("Helvetica").fontSize(10);
    doc.moveDown(0.4);
    doc.text(`Total Workers: ${summary.totalWorkers}`);
    doc.text(`Total Pieces Produced: ${summary.totalPieces}`);
    doc.text(`Total Amount Earned: Rs. ${money(summary.totalAmount)}`);
    doc.text(`Highest Paid Worker: ${summary.topWorker.worker} (Rs. ${money(summary.topWorker.amount)})`);
    doc.moveDown(1.2);

    doc.font("Helvetica-Bold").fontSize(12).text("Worker-wise Breakdown");
    doc.moveDown(0.5);

    const col = { worker: 40, item: 210, pieces: 340, amount: 430 };
    const colW = { worker: 165, item: 125, pieces: 85, amount: 100 };
    const headerY = doc.y;
    doc.fontSize(10).font("Helvetica-Bold");
    doc.text("Worker", col.worker, headerY, { width: colW.worker });
    doc.text("Item(s)", col.item, headerY, { width: colW.item });
    doc.text("Pieces", col.pieces, headerY, { width: colW.pieces });
    doc.text("Amount", col.amount, headerY, { width: colW.amount });
    doc.moveDown(0.5);
    doc.font("Helvetica");
    doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke();
    doc.moveDown(0.3);

    for (const r of summary.rows) {
      const rowY = doc.y;
      doc.text(r.worker, col.worker, rowY, { width: colW.worker });
      doc.text([...new Set(r.items)].join(", "), col.item, rowY, { width: colW.item });
      doc.text(String(r.pieces), col.pieces, rowY, { width: colW.pieces });
      doc.text(`Rs. ${money(r.amount)}`, col.amount, rowY, { width: colW.amount });
      doc.moveDown(0.6);
    }

    doc.moveDown(0.4);
    doc.moveTo(40, doc.y).lineTo(555, doc.y).stroke();
    doc.moveDown(0.5);
    doc.font("Helvetica-Bold").fontSize(12);
    doc.text(`Grand Total: Rs. ${money(summary.totalAmount)}`, col.amount - 130);

    const footerY = 780;
    doc.font("Helvetica").fontSize(8).fillColor("gray")
      .text("Powered by Claude AI", 40, footerY, { align: "center", width: 515 });

    doc.end();
    stream.on("finish", resolve);
    stream.on("error", reject);
  });
}

async function main() {
  const { latestDate, entries } = await loadLatestDayEntries();
  const summary = summarize(entries);
  console.log(`Report date: ${latestDate}`);
  console.log(`Workers: ${summary.totalWorkers}, Pieces: ${summary.totalPieces}, Amount: Rs. ${money(summary.totalAmount)}`);
  console.log(`Top worker: ${summary.topWorker.worker} (Rs. ${money(summary.topWorker.amount)})`);

  const outDir = new URL("../reports/", import.meta.url);
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  const pdfPath = new URL(`ma-textile-report-${latestDate}.pdf`, outDir);

  await buildPdf(latestDate, summary, pdfPath);
  console.log(`PDF ban gaya: ${pdfPath.pathname.slice(1)}`);

  const authDir = new URL("../baileys_auth/", import.meta.url).pathname.slice(1);
  const { state, saveCreds } = await useMultiFileAuthState(authDir);

  async function sendReport(sock) {
    const [result] = await sock.onWhatsApp(TARGET_NUMBER);
    if (!result?.exists) {
      console.error(
        `${TARGET_NUMBER} WhatsApp par registered nahi mila. Number format check karo (country code ke saath, koi + ya space na ho).`
      );
      return;
    }
    console.log(`Number verified: ${result.jid}`);
    const pdfBuffer = readFileSync(pdfPath);
    const caption = `🧵 MA Textile Business Report - ${latestDate}\nWorkers: ${summary.totalWorkers} | Pieces: ${summary.totalPieces} | Total: Rs. ${money(summary.totalAmount)}\nTop: ${summary.topWorker.worker} (Rs. ${money(summary.topWorker.amount)})`;
    const sentMsg = await sock.sendMessage(result.jid, {
      document: pdfBuffer,
      mimetype: "application/pdf",
      fileName: `ma-textile-report-${latestDate}.pdf`,
      caption,
    });
    console.log(`WhatsApp par bhej diya: ${TARGET_NUMBER} (msg id: ${sentMsg?.key?.id})`);
  }

  function connect() {
    const sock = makeWASocket({
      auth: state,
      logger: pino({ level: "silent" }),
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        console.log("\nWhatsApp se link karne ke liye ye QR scan karo (WhatsApp > Linked Devices):\n");
        qrcode.generate(qr, { small: true });
      }

      if (connection === "open") {
        try {
          await sendReport(sock);
        } catch (err) {
          console.error("WhatsApp send failed:", err);
        } finally {
          sock.end(undefined);
          process.exit(0);
        }
      } else if (connection === "close") {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;
        if (loggedOut) {
          console.error("Logged out - baileys_auth/ delete karke dobara QR scan karo.");
          process.exit(1);
        }
        console.log(`Connection band hua (status ${statusCode}), reconnect ho raha hai...`);
        connect();
      }
    });
  }

  connect();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
