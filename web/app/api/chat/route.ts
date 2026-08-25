import Anthropic from "@anthropic-ai/sdk";
import { addPayment, getBalance, listWorkers, profitReport, totalPayment } from "@/lib/ledger";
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

async function executeTool(name: string, input: Record<string, unknown>): Promise<string> {
  switch (name) {
    case "list_workers":
      return JSON.stringify(await listWorkers());
    case "total_payment":
      return await totalPayment(String(input.name ?? ""));
    case "profit_report":
      return await profitReport();
    case "add_payment":
      return await addPayment({
        name: String(input.name ?? ""),
        item: String(input.item ?? ""),
        pieces: Number(input.pieces ?? 0),
        rate: Number(input.rate ?? 0),
        date: input.date ? String(input.date) : undefined,
      });
    case "get_balance":
      return await getBalance();
    case "send_whatsapp_report":
      return await sendBalanceReportOnWhatsApp();
    default:
      return `Unknown tool: ${name}`;
  }
}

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
            send({ type: "status", phase: "tool", tool: toolUse.name });
            let result: string;
            try {
              result = await executeTool(toolUse.name, toolUse.input as Record<string, unknown>);
            } catch (err) {
              result = `Error: ${err instanceof Error ? err.message : String(err)}`;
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
