import "dotenv/config";
import { readFileSync, existsSync, mkdirSync, createWriteStream } from "fs";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import PDFDocument from "pdfkit";
import makeWASocket, { useMultiFileAuthState, DisconnectReason } from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import pino from "pino";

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
    const caption =
      entries.length === 0
        ? `MA Textile - ${today()}: aaj koi entry nahi hui.`
        : `MA Textile Daily Ledger - ${today()} (${entries.length} entries)`;
    const sentMsg = await sock.sendMessage(result.jid, {
      document: pdfBuffer,
      mimetype: "application/pdf",
      fileName: `ledger-${today()}.pdf`,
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
        // restartRequired (515) and other transient codes: WhatsApp expects a reconnect
        // right after QR pairing, so retry with the same (now-saved) credentials.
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
