import "dotenv/config";
import { readFileSync, readdirSync, statSync, existsSync, mkdirSync, createWriteStream } from "fs";
import path from "path";
import PDFDocument from "pdfkit";
import makeWASocket, { useMultiFileAuthState, DisconnectReason } from "@whiskeysockets/baileys";
import qrcode from "qrcode-terminal";
import pino from "pino";

const TARGET_NUMBER = process.env.WHATSAPP_TARGET || "";
if (!TARGET_NUMBER) {
  console.error("WHATSAPP_TARGET missing. Set it in .env, e.g. WHATSAPP_TARGET=923001234567");
  process.exit(1);
}

const LEVELDB_DIR = path.join(process.env.APPDATA, "LedgerFlow", "Local Storage", "leveldb");
const LOCALSTORAGE_KEY_MARKER = '"ledger":[';

// LedgerFlow (Electron) saves its state as a single JSON blob under the "ledgerflow_v2"
// localStorage key, backed by a Chromium leveldb. There's no exported JSON file, so we
// read the raw leveldb WAL/table files directly instead of opening the DB (which could
// collide with the LedgerFlow app itself holding the LOCK file).
function extractBalancedJson(text, startIdx) {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = startIdx; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return text.slice(startIdx, i + 1);
    }
  }
  return null;
}

function readLedgerFlowData() {
  if (!existsSync(LEVELDB_DIR)) {
    throw new Error(`LedgerFlow localStorage folder nahi mili: ${LEVELDB_DIR}. App kam se kam ek dafa chalao.`);
  }

  const files = readdirSync(LEVELDB_DIR)
    .filter((f) => f.endsWith(".log") || f.endsWith(".ldb"))
    .map((f) => {
      const p = path.join(LEVELDB_DIR, f);
      return { path: p, mtime: statSync(p).mtimeMs };
    })
    .sort((a, b) => a.mtime - b.mtime); // oldest -> newest, so the last match wins

  let latestData = null;
  for (const file of files) {
    const text = readFileSync(file.path).toString("latin1"); // 1:1 byte mapping, no mangling
    let searchFrom = 0;
    while (true) {
      const markerIdx = text.indexOf(LOCALSTORAGE_KEY_MARKER, searchFrom);
      if (markerIdx === -1) break;
      const objStart = text.lastIndexOf("{", markerIdx);
      searchFrom = markerIdx + LOCALSTORAGE_KEY_MARKER.length;
      if (objStart === -1) continue;
      const jsonStr = extractBalancedJson(text, objStart);
      if (!jsonStr) continue;
      try {
        const parsed = JSON.parse(jsonStr);
        if (Array.isArray(parsed.ledger) && Array.isArray(parsed.payments)) {
          latestData = parsed; // keep overwriting -> last valid match across files = newest write
        }
      } catch {
        // compacted .ldb blocks are sometimes compressed/garbled; skip unparsable fragments
      }
    }
  }

  if (!latestData) {
    throw new Error("LedgerFlow ka data leveldb files mein nahi mila. App khol kar kam se kam ek entry save karo.");
  }
  return latestData;
}

function toISODate(d) {
  return d.toISOString().slice(0, 10);
}

// Most recently completed Monday-Sunday week relative to referenceDate.
// Run on a Monday, this is "yesterday's week" (last Mon - last Sun).
function getLastWeekRange(referenceDate = new Date()) {
  const d = new Date(referenceDate);
  d.setHours(0, 0, 0, 0);
  const day = d.getDay(); // Sun=0 .. Sat=6
  const daysSinceSunday = day === 0 ? 7 : day;
  const weekEnd = new Date(d);
  weekEnd.setDate(d.getDate() - daysSinceSunday);
  const weekStart = new Date(weekEnd);
  weekStart.setDate(weekEnd.getDate() - 6);
  return { weekStart, weekEnd };
}

function money(n) {
  const num = Number(n) || 0;
  return num % 1 === 0 ? num.toLocaleString("en-PK") : num.toLocaleString("en-PK", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function buildWeeklyReport(data, weekStart, weekEnd) {
  const weekStartStr = toISODate(weekStart);
  const weekEndStr = toISODate(weekEnd);

  const weekEntries = data.ledger
    .filter((e) => e.date && e.date >= weekStartStr && e.date <= weekEndStr)
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const weekPayments = data.payments.filter((p) => p.date && p.date >= weekStartStr && p.date <= weekEndStr);

  const totalPieces = weekEntries.reduce((s, e) => s + (Number(e.pieces) || 0), 0);
  const totalWorkAmount = weekEntries.reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const totalPaid = weekPayments.reduce((s, p) => s + (Number(p.amount) || 0), 0);

  // Final balance = running khata balance as of the end of this week (all-time work
  // amount minus all-time payments up to weekEnd), not just this week's net movement.
  const cumulativeWork = data.ledger
    .filter((e) => e.date && e.date <= weekEndStr)
    .reduce((s, e) => s + (Number(e.amount) || 0), 0);
  const cumulativePaid = data.payments
    .filter((p) => !p.date || p.date <= weekEndStr)
    .reduce((s, p) => s + (Number(p.amount) || 0), 0);
  const finalBalance = cumulativeWork - cumulativePaid;

  return {
    weekStartStr,
    weekEndStr,
    weekEntries,
    totalPieces,
    totalWorkAmount,
    totalPaid,
    finalBalance,
  };
}

const COL = { party: 40, date: 130, item: 190, pieces: 300, rate: 350, amount: 400 };
const COL_W = { party: 85, date: 55, item: 105, pieces: 45, rate: 45, amount: 100 };
const PAGE_BOTTOM = 760;

function drawTableHeader(doc) {
  const y = doc.y;
  doc.fontSize(10).font("Helvetica-Bold");
  doc.text("Party", COL.party, y, { width: COL_W.party });
  doc.text("Date", COL.date, y, { width: COL_W.date });
  doc.text("Item", COL.item, y, { width: COL_W.item });
  doc.text("Pieces", COL.pieces, y, { width: COL_W.pieces });
  doc.text("Rate", COL.rate, y, { width: COL_W.rate });
  doc.text("Amount", COL.amount, y, { width: COL_W.amount });
  doc.moveDown(0.5);
  doc.font("Helvetica");
  doc.moveTo(40, doc.y).lineTo(520, doc.y).stroke();
  doc.moveDown(0.3);
}

function buildPdf(report, filePath) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40, size: "A4" });
    const stream = doc.pipe(createWriteStream(filePath));

    doc.fontSize(18).font("Helvetica-Bold").text("MA Textile | Weekly Summary", { align: "center" });
    doc.font("Helvetica").fontSize(11).text(
      `Period: ${report.weekStartStr} to ${report.weekEndStr} (Monday - Sunday)`,
      { align: "center" }
    );
    doc.moveDown(1.5);

    if (report.weekEntries.length === 0) {
      doc.fontSize(12).text("Is hafte koi entry nahi hui.");
    } else {
      drawTableHeader(doc);
      for (const e of report.weekEntries) {
        if (doc.y > PAGE_BOTTOM) {
          doc.addPage();
          drawTableHeader(doc);
        }
        const rowY = doc.y;
        doc.text(String(e.party || ""), COL.party, rowY, { width: COL_W.party });
        doc.text(String(e.date || ""), COL.date, rowY, { width: COL_W.date });
        doc.text(String(e.item || ""), COL.item, rowY, { width: COL_W.item });
        doc.text(String(e.pieces ?? ""), COL.pieces, rowY, { width: COL_W.pieces });
        doc.text(money(e.rate), COL.rate, rowY, { width: COL_W.rate });
        doc.text(money(e.amount), COL.amount, rowY, { width: COL_W.amount });
        doc.moveDown(0.6);
      }
      doc.moveDown(0.3);
      doc.moveTo(40, doc.y).lineTo(520, doc.y).stroke();
      doc.moveDown(0.5);
    }

    if (doc.y > PAGE_BOTTOM - 100) doc.addPage();

    doc.font("Helvetica-Bold").fontSize(11).text("Summary", 40);
    doc.font("Helvetica").fontSize(10);
    doc.moveDown(0.3);
    doc.text(`Total Pieces: ${report.totalPieces.toLocaleString("en-PK")}`, 40);
    doc.text(`Total Work Amount: Rs. ${money(report.totalWorkAmount)}`, 40);
    doc.text(`Total Paid: Rs. ${money(report.totalPaid)}`, 40);
    doc.font("Helvetica-Bold").text(`Final Balance (as of ${report.weekEndStr}): Rs. ${money(report.finalBalance)}`, 40);

    doc.moveDown(1.5);
    doc.font("Helvetica").fontSize(8).fillColor("gray").text(`Generated on ${new Date().toISOString().slice(0, 19).replace("T", " ")}`, 40);

    doc.end();
    stream.on("finish", resolve);
    stream.on("error", reject);
  });
}

async function main() {
  const data = readLedgerFlowData();
  const { weekStart, weekEnd } = getLastWeekRange();
  const report = buildWeeklyReport(data, weekStart, weekEnd);
  console.log(
    `Week ${report.weekStartStr} to ${report.weekEndStr}: ${report.weekEntries.length} entries, ` +
      `Rs. ${money(report.totalWorkAmount)} work, Rs. ${money(report.totalPaid)} paid, ` +
      `Rs. ${money(report.finalBalance)} final balance.`
  );

  const outDir = new URL("../reports/", import.meta.url);
  if (!existsSync(outDir)) mkdirSync(outDir, { recursive: true });
  const pdfPath = new URL(`ledgerflow-weekly-${report.weekEndStr}.pdf`, outDir);

  await buildPdf(report, pdfPath);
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
      report.weekEntries.length === 0
        ? `MA Textile Weekly Summary - ${report.weekStartStr} to ${report.weekEndStr}: is hafte koi entry nahi hui.`
        : `MA Textile Weekly Summary - ${report.weekStartStr} to ${report.weekEndStr} (${report.weekEntries.length} entries)`;
    const sentMsg = await sock.sendMessage(result.jid, {
      document: pdfBuffer,
      mimetype: "application/pdf",
      fileName: `ledgerflow-weekly-${report.weekEndStr}.pdf`,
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
