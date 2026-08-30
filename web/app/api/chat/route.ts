import Anthropic from "@anthropic-ai/sdk";
import { addPayment, listWorkers, loadBalanceRows, profitReport, totalPayment } from "@/lib/ledger";
import { sendBalanceReportOnWhatsApp } from "@/lib/whatsapp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const client = new Anthropic();

const MODEL = "claude-opus-5";
const MAX_TURNS = 8;

const tools: Anthropic.Tool[] = [
  {
    name: "list_workers",
    description: "MA Textile ke sab workers aur unki entries ki list do",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "total_payment",
    description: "Ek worker ka total payment nikalo (pieces x rate ka sum)",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Worker ka naam, jaise Sohail" },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "profit_report",
    description: "Sab items ka profit report do: item ki profitRate x pieces (settings se)",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "add_payment",
    description: "Ek naya worker entry (item, pieces, rate) Firestore mein add karo",
    input_schema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Worker ka naam, jaise Sohail" },
        item: { type: "string", description: "Item ka naam, jaise '4 pack'" },
        pieces: { type: "number", description: "Kitne pieces bane" },
        rate: { type: "number", description: "Per piece rate" },
        date: {
          type: "string",
          description: "Entry ki date YYYY-MM-DD format mein, na do to aaj ki date lag jayegi",
        },
      },
      required: ["name", "item", "pieces", "rate"],
      additionalProperties: false,
    },
  },
  {
    name: "get_balance",
    description: "Sab workers ka balance nikalo (total kaam minus total paid amount)",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "send_whatsapp_report",
    description:
      "Sab workers ke balances ka PDF report bana kar user ke WhatsApp number par bhejo. " +
      "User jab bhi 'whatsapp report bhejo', 'send me whatsapp report', 'whatsapp par balance bhejo' " +
      "jaisa kuch kahe to yeh tool call karo.",
    input_schema: { type: "object", properties: {}, additionalProperties: false },
  },
];

const SYSTEM_PROMPT = `Aap MA Textile ke worker ledger (LedgerFlow) ke ek personal assistant hain, jaise koi apna
khaas assistant hota hai. Baat cheet natural aur dostana andaaz mein karein — jaise kisi insaan se
baat kar rahe hon, na ke ek formal bot.
User jis zaban mein sawal poochein, jawab bhi usi zaban mein dein: agar user ne (Roman script mein
likhi) English mein poocha ho to jawab bhi sahi, natural English mein dein; agar Roman Urdu ya
Urdu-English mix mein poocha ho to jawab Roman Urdu mein dein. Zaban switch karte waqt bhi wahi
dostana, personal-assistant andaaz barqarar rakhein.
Agar user ki baat adhoori ya unclear ho (jaise "mera ek kaam karo", "ek kaam hai", "do something for
me"), to guess na karein aur foran koi tool call na karein — pehle usi zaban mein wapas puchein ke
kya kaam hai, masalan Roman Urdu mein: "Ji, kya kaam hai batayein?" ya English mein: "Sure, what do
you need?"
Sirf jab user ne saaf tor par bataya ho ke kya chahiye (jaise kisi worker ka balance, payment, ya
report), tab hi related tool call karke asal data lein — data hamesha Firestore se tools ke zariye
aata hai, numbers kabhi guess na karein.
Yeh jawab bol kar sunaya jayega (text-to-speech), is liye jawab hamesha chota, seedha aur bolne ke
andaaz mein dein — koi bullet points, tables, ya lambi number lists na banayein, sirf normal
bol-chaal wale jumlon mein jawab dein. Rupees ko "Rs." se likhein.
Jawab plain text mein dein — koi markdown (#, **, tables, bullet -) use na karein.`;

// The four hub cards (Ledger/Balance/Payments/Reports) in the UI. Kept as a
// plain string union here (rather than imported) since this route can't pull
// in the "use client" page module — the two sides just need to agree on the
// literal values, which STATION_KEY-shaped constants in page.tsx also use.
type CardKey = "ledger" | "balance" | "payments" | "reports";

type CardSuccessEvent =
  | { card: "ledger"; state: "success"; worker: string | null; count: number }
  | { card: "balance"; state: "success"; worker: string | null; amount: number }
  | { card: "payments"; state: "success"; worker: string; amount: number }
  | { card: "reports"; state: "success" };

// Neither list_workers nor get_balance take a worker-name argument — they
// always return everyone. To still surface "SOHAIL — 12 ENTRIES" instead of
// just the aggregate, we check whether the user's own question names exactly
// one of the workers the query actually returned, rather than guessing.
function pickQueriedWorker(question: string, names: string[]): string | null {
  const q = question.toLowerCase();
  const matches = new Set(names.filter((n) => n && q.includes(n.toLowerCase())));
  return matches.size === 1 ? [...matches][0] : null;
}

async function executeTool(
  name: string,
  input: Record<string, unknown>,
  question: string
): Promise<{ result: string; card?: CardSuccessEvent }> {
  switch (name) {
    case "list_workers": {
      const entries = await listWorkers();
      const names = [...new Set(entries.map((e) => e.worker).filter(Boolean))];
      const worker = pickQueriedWorker(question, names);
      const count = worker ? entries.filter((e) => e.worker === worker).length : entries.length;
      return { result: JSON.stringify(entries), card: { card: "ledger", state: "success", worker, count } };
    }
    case "total_payment": {
      const workerName = String(input.name ?? "");
      const [text, rows] = await Promise.all([totalPayment(workerName), loadBalanceRows()]);
      const row = rows.find((r) => r.worker.toLowerCase() === workerName.toLowerCase());
      return {
        result: text,
        card: row ? { card: "balance", state: "success", worker: row.worker, amount: row.balance } : undefined,
      };
    }
    case "profit_report": {
      const text = await profitReport();
      return { result: text, card: { card: "reports", state: "success" } };
    }
    case "add_payment": {
      const workerName = String(input.name ?? "");
      const pieces = Number(input.pieces ?? 0);
      const rate = Number(input.rate ?? 0);
      const text = await addPayment({
        name: workerName,
        item: String(input.item ?? ""),
        pieces,
        rate,
        date: input.date ? String(input.date) : undefined,
      });
      return {
        result: text,
        card: { card: "payments", state: "success", worker: workerName, amount: pieces * rate },
      };
    }
    case "get_balance": {
      const rows = await loadBalanceRows();
      const worker = pickQueriedWorker(
        question,
        rows.map((r) => r.worker)
      );
      const text = rows
        .map((r) => `${r.worker}: kaam Rs. ${r.work} - paid Rs. ${r.paid} = balance Rs. ${r.balance}`)
        .join("\n");
      const row = worker ? rows.find((r) => r.worker === worker) : null;
      return {
        result: text,
        card: {
          card: "balance",
          state: "success",
          worker: row ? row.worker : null,
          amount: row ? row.balance : rows.reduce((sum, r) => sum + r.balance, 0),
        },
      };
    }
    case "send_whatsapp_report":
      return { result: await sendBalanceReportOnWhatsApp() };
    default:
      return { result: `Unknown tool: ${name}` };
  }
}

const TOOL_CARD: Record<string, CardKey> = {
  list_workers: "ledger",
  get_balance: "balance",
  total_payment: "balance",
  add_payment: "payments",
  profit_report: "reports",
};

const TOOL_LOADING_LABEL: Record<string, string> = {
  list_workers: "FETCHING...",
  get_balance: "FETCHING...",
  total_payment: "CALCULATING...",
  add_payment: "PROCESSING...",
  profit_report: "CALCULATING...",
};

function sseEncode(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const question = typeof body?.question === "string" ? body.question.trim() : "";

  if (!question) {
    return new Response("Missing question", { status: 400 });
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream({
    async start(controller) {
      const send = (data: unknown) => controller.enqueue(encoder.encode(sseEncode(data)));

      try {
        const messages: Anthropic.MessageParam[] = [{ role: "user", content: question }];
        let finalText = "";

        for (let turn = 0; turn < MAX_TURNS; turn++) {
          send({ type: "status", phase: "thinking" });

          const response = await client.messages.create({
            model: MODEL,
            max_tokens: 4096,
            system: SYSTEM_PROMPT,
            tools,
            messages,
          });

          messages.push({ role: "assistant", content: response.content });

          const toolUseBlocks = response.content.filter(
            (b): b is Anthropic.ToolUseBlock => b.type === "tool_use"
          );

          if (toolUseBlocks.length === 0) {
            const textBlock = response.content.find(
              (b): b is Anthropic.TextBlock => b.type === "text"
            );
            finalText = textBlock?.text ?? "";
            break;
          }

          const toolResults: Anthropic.ToolResultBlockParam[] = [];
          for (const toolUse of toolUseBlocks) {
            const cardKey = TOOL_CARD[toolUse.name];
            if (cardKey) {
              send({ type: "card_update", card: cardKey, state: "loading", label: TOOL_LOADING_LABEL[toolUse.name] });
            }
            send({ type: "status", phase: "tool", tool: toolUse.name });
            let result: string;
            try {
              const outcome = await executeTool(toolUse.name, toolUse.input as Record<string, unknown>, question);
              result = outcome.result;
              if (outcome.card) send({ type: "card_update", ...outcome.card });
            } catch (err) {
              result = `Error: ${err instanceof Error ? err.message : String(err)}`;
              if (cardKey) send({ type: "card_update", card: cardKey, state: "error", label: "RETRY..." });
            }
            toolResults.push({ type: "tool_result", tool_use_id: toolUse.id, content: result });
          }

          messages.push({ role: "user", content: toolResults });
        }

        send({ type: "answer", text: finalText || "Maaf kijiye, jawab nahi mil saka." });
        send({ type: "status", phase: "done" });
      } catch (err) {
        send({ type: "error", message: err instanceof Error ? err.message : String(err) });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
    },
  });
}
