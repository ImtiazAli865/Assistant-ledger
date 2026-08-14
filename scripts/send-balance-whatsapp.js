import "dotenv/config";
import { readFileSync, existsSync, mkdirSync, createWriteStream } from "fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import PDFDocument from "pdfkit";
import makeWASocket, { useMultiFileAuthState, DisconnectReason } from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import pino from "pino";

const TARGET_NUMBER = process.env.WHATSAPP_TARGET || "";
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

async function loadBalances() {
  const userDocs = await db.collection("workerLedger").listDocuments();
  if (userDocs.length === 0) throw new Error("workerLedger collection mein koi user data nahi mila.");
  const userRef = userDocs[0];

  const [entriesSnap, paymentsSnap] = await Promise.all([
    userRef.collection("entries").get(),
    userRef.collection("payments").get(),
  ]);
  const entries = entriesSnap.docs.map((d) => d.data());
  const payments = paymentsSnap.docs.map((d) => d.data());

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
  return workers.map((w) => {
    const work = workByWorker.get(w) || 0;
    const paid = paidByWorker.get(w) || 0;
    return { worker: w, work, paid, balance: work - paid };
  });
}

function money(n) {
  return Number(n).toLocaleString("en-PK");
}

function buildPdf(balances, filePath) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40 });
    const stream = doc.pipe(createWriteStream(filePath));

    doc.fontSize(18).text("MA Textile - Worker Balances", { align: "center" });
    doc.fontSize(11).text(today(), { align: "center" });
    doc.moveDown(1.5);

    const colX = { worker: 40, work: 220, paid: 320, balance: 420 };
    const headerY = doc.y;
    doc.fontSize(10).font("Helvetica-Bold");
    doc.text("Worker", colX.worker, headerY);
    doc.text("Kaam", colX.work, headerY);
    doc.text("Paid", colX.paid, headerY);
    doc.text("Balance", colX.balance, headerY);
    doc.moveDown(0.5);
    doc.font("Helvetica");
    doc.moveTo(40, doc.y).lineTo(520, doc.y).stroke();
    doc.moveDown(0.3);

    let totalWork = 0;
    let totalPaid = 0;
    let totalBalance = 0;
    for (const b of balances) {
      totalWork += b.work;
      totalPaid += b.paid;
      totalBalance += b.balance;
      const rowY = doc.y;
      doc.text(b.worker, colX.worker, rowY, { width: 170 });
      doc.text(money(b.work), colX.work, rowY, { width: 90 });
      doc.text(money(b.paid), colX.paid, rowY, { width: 90 });
      doc.text(money(b.balance), colX.balance, rowY, { width: 90 });
      doc.moveDown(0.6);
    }

    doc.moveDown(0.5);
    doc.moveTo(40, doc.y).lineTo(520, doc.y).stroke();
    doc.moveDown(0.5);
    doc.font("Helvetica-Bold");
    doc.text("Total", colX.worker, doc.y, { continued: false });
    const totalY = doc.y - doc.currentLineHeight();
    doc.text(money(totalWork), colX.work, totalY, { width: 90 });
    doc.text(money(totalPaid), colX.paid, totalY, { width: 90 });
    doc.text(money(totalBalance), colX.balance, totalY, { width: 90 });

    doc.end();
    stream.on("finish", resolve);
    stream.on("error", reject);
  });
}

async function main() {
  const balances = await loadBalances();
  console.log(`${balances.length} workers ka balance nikala.`);

  const outDir = new URL("../reports/", import.meta.url);
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  const pdfPath = new URL(`worker-balances-${today()}.pdf`, outDir);

  await buildPdf(balances, pdfPath);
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
    const caption = `MA Textile - Worker Balances (${today()}, ${balances.length} workers)`;
    const sentMsg = await sock.sendMessage(result.jid, {
      document: pdfBuffer,
      mimetype: "application/pdf",
      fileName: `worker-balances-${today()}.pdf`,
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
