import "dotenv/config";
import { readFileSync, existsSync } from "fs";
import { execSync } from "child_process";
import makeWASocket, { useMultiFileAuthState, DisconnectReason } from "@whiskeysockets/baileys";
import pino from "pino";

const TARGET_NUMBER = process.env.WHATSAPP_TARGET || "";
if (!TARGET_NUMBER) {
  console.error("WHATSAPP_TARGET missing. Set it in .env, e.g. WHATSAPP_TARGET=923001234567");
  process.exit(1);
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

function checkTaskAndLog() {
  let lastRun = "unknown";
  let lastResult = "unknown";
  try {
    const taskInfo = execSync('schtasks /Query /TN "LedgerWhatsAppSend" /V /FO LIST', {
      encoding: "utf8",
    });
    lastRun = (taskInfo.match(/Last Run Time:\s*(.+)/)?.[1] || "unknown").trim();
    lastResult = (taskInfo.match(/Last Result:\s*(.+)/)?.[1] || "unknown").trim();
  } catch (err) {
    lastResult = `query failed: ${err.message}`;
  }

  const logPath = new URL("../logs/whatsapp-send.log", import.meta.url);
  let logTail = "(log file not found)";
  let sentToday = false;
  if (existsSync(logPath)) {
    const content = readFileSync(logPath, "utf8");
    const lines = content.trim().split("\n");
    logTail = lines.slice(-12).join("\n");
    // Find the last run block for today's date and check it ended in a successful send.
    const todayIdx = content.lastIndexOf(today());
    const relevant = todayIdx >= 0 ? content.slice(todayIdx) : content;
    sentToday = relevant.includes("WhatsApp par bhej diya");
  }

  return { lastRun, lastResult, logTail, sentToday };
}

async function sendConfirmation({ lastRun, lastResult, logTail, sentToday }) {
  const authDir = new URL("../baileys_auth/", import.meta.url).pathname.slice(1);
  const { state, saveCreds } = await useMultiFileAuthState(authDir);

  const statusLine = sentToday
    ? `Ledger PDF successfully bheja gaya (${today()}, 9 PM run).`
    : `Ledger PDF send FAIL ho gaya ya nahi bheja gaya (${today()}, 9 PM run).`;

  const message =
    `LedgerWhatsAppSend Check-in - ${today()}\n\n` +
    `${statusLine}\n\n` +
    `Task Last Run: ${lastRun}\n` +
    `Task Last Result: ${lastResult}\n\n` +
    `Log (last lines):\n${logTail}`;

  function connect() {
    const sock = makeWASocket({
      auth: state,
      logger: pino({ level: "silent" }),
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect } = update;

      if (connection === "open") {
        try {
          const [result] = await sock.onWhatsApp(TARGET_NUMBER);
          if (!result?.exists) {
            console.error(`${TARGET_NUMBER} WhatsApp par registered nahi mila.`);
            return;
          }
          const sentMsg = await sock.sendMessage(result.jid, { text: message });
          console.log(`Check-in bhej diya: ${TARGET_NUMBER} (msg id: ${sentMsg?.key?.id})`);
        } catch (err) {
          console.error("Check-in send failed:", err);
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

async function main() {
  const status = checkTaskAndLog();
  console.log(`Task Last Run: ${status.lastRun}`);
  console.log(`Task Last Result: ${status.lastResult}`);
  console.log(`Sent today: ${status.sentToday}`);
  await sendConfirmation(status);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
