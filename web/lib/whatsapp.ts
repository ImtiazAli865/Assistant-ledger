import { readFileSync } from "fs";
import path from "path";
import PDFDocument from "pdfkit";
// Aliased away from its original "use..." name — it's a plain async loader,
// not a React hook, but the eslint-plugin-react-hooks naming check can't tell.
import makeWASocket, { useMultiFileAuthState as loadAuthState, DisconnectReason } from "@whiskeysockets/baileys";
import pino from "pino";
import { loadBalanceRows, type BalanceRow } from "./ledger";

// baileys_auth/ (the linked WhatsApp Web session) lives at the repo root,
// alongside the scripts/*.js CLI tools that originally sent these reports —
// same fallback pattern as loadServiceAccount() in firestore.ts.
function repoRoot(): string {
  return path.join(process.cwd(), "..");
}

function loadWhatsappTarget(): string {
  if (process.env.WHATSAPP_TARGET) return process.env.WHATSAPP_TARGET;
  try {
    const content = readFileSync(path.join(repoRoot(), ".env"), "utf8");
    const match = content.match(/^WHATSAPP_TARGET=(.+)$/m);
    if (match) return match[1].trim();
  } catch {
    // no root .env — fall through to the empty-target error below
  }
  return "";
}

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function money(n: number): string {
  return n.toLocaleString("en-PK");
}

function buildBalancePdf(rows: BalanceRow[]): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 40 });
    const chunks: Buffer[] = [];
    doc.on("data", (chunk: Buffer) => chunks.push(chunk));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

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
    for (const r of rows) {
      totalWork += r.work;
      totalPaid += r.paid;
      totalBalance += r.balance;
      const rowY = doc.y;
      doc.text(r.worker, colX.worker, rowY, { width: 170 });
      doc.text(money(r.work), colX.work, rowY, { width: 90 });
      doc.text(money(r.paid), colX.paid, rowY, { width: 90 });
      doc.text(money(r.balance), colX.balance, rowY, { width: 90 });
      doc.moveDown(0.6);
    }

    doc.moveDown(0.5);
    doc.moveTo(40, doc.y).lineTo(520, doc.y).stroke();
    doc.moveDown(0.5);
    doc.font("Helvetica-Bold");
    doc.text("Total", colX.worker, doc.y);
    const totalY = doc.y - doc.currentLineHeight();
    doc.text(money(totalWork), colX.work, totalY, { width: 90 });
    doc.text(money(totalPaid), colX.paid, totalY, { width: 90 });
    doc.text(money(totalBalance), colX.balance, totalY, { width: 90 });

    doc.end();
  });
}

// Opens a fresh WhatsApp Web socket (reusing the already-linked baileys_auth/
// session), sends one PDF, then closes — a single-shot version of
// scripts/send-balance-whatsapp.js's connect() loop, sized for one HTTP
// request instead of a long-running CLI process.
async function sendPdfOverWhatsApp(target: string, pdf: Buffer, fileName: string, caption: string): Promise<string> {
  const authDir = path.join(repoRoot(), "baileys_auth");
  const { state, saveCreds } = await loadAuthState(authDir);

  return new Promise((resolve) => {
    let settled = false;
    const sock = makeWASocket({ auth: state, logger: pino({ level: "silent" }) });

    const finish = (message: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve(message);
    };

    const timeout = setTimeout(() => {
      try {
        sock.end(undefined);
      } catch {
        // socket may already be closed
      }
      finish("WhatsApp connection timeout ho gaya. baileys_auth/ session check karein (link karne ke liye 'node scripts/send-balance-whatsapp.js' chalayein).");
    }, 25000);

    sock.ev.on("creds.update", saveCreds);
    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr && !settled) {
        try {
          sock.end(undefined);
        } catch {
          // ignore
        }
        finish("WhatsApp session linked nahi hai. Terminal mein 'node scripts/send-balance-whatsapp.js' chala kar QR scan karein, phir dobara try karein.");
        return;
      }

      if (connection === "open" && !settled) {
        try {
          const result = (await sock.onWhatsApp(target))?.[0];
          if (!result?.exists) {
            finish(`${target} WhatsApp par registered nahi mila. Number format check karein (country code ke saath, koi + ya space na ho).`);
            return;
          }
          await sock.sendMessage(result.jid, {
            document: pdf,
            mimetype: "application/pdf",
            fileName,
            caption,
          });
          finish(`WhatsApp par report bhej diya gaya hai (${target}).`);
        } catch (err) {
          finish(`WhatsApp send fail hui: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          try {
            sock.end(undefined);
          } catch {
            // ignore
          }
        }
      } else if (connection === "close" && !settled) {
        const statusCode = (lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)
          ?.output?.statusCode;
        if (statusCode === DisconnectReason.loggedOut) {
          finish("WhatsApp session logged out ho chuki hai. baileys_auth/ delete karke dobara QR scan se link karein.");
        }
        // Any other close before "open" is left to the overall timeout above.
      }
    });
  });
}

export async function sendBalanceReportOnWhatsApp(): Promise<string> {
  const target = loadWhatsappTarget();
  if (!target) {
    return "WHATSAPP_TARGET set nahi hai — .env mein number add karein (jaise WHATSAPP_TARGET=923001234567).";
  }

  const rows = await loadBalanceRows();
  if (rows.length === 0) {
    return "Koi worker balance data nahi mila, report nahi banayi.";
  }

  const pdf = await buildBalancePdf(rows);
  const date = today();
  return sendPdfOverWhatsApp(
    target,
    pdf,
    `worker-balances-${date}.pdf`,
    `MA Textile - Worker Balances (${date}, ${rows.length} workers)`
  );
}
