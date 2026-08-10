import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { readFileSync } from "fs";

// Data load karo
const loadData = () => JSON.parse(readFileSync(new URL("./workers.json", import.meta.url), "utf8"));

// 1. Server banao - naam aur version do
const server = new McpServer({
  name: "ledger-mcp",
  version: "1.0.0",
});

// 2. TOOL #1: Sab workers ki list
server.tool(
  "list_workers",
  "MA Textile ke sab workers aur unki entries ki list do",
  {},
  async () => {
    const data = loadData();
    return {
      content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    };
  }
);

// 3. TOOL #2: Kisi worker ka total payment
server.tool(
  "total_payment",
  "Ek worker ka total payment nikalo (pieces x rate ka sum)",
  { name: z.string().describe("Worker ka naam, jaise Rashid") },
  async ({ name }) => {
    const data = loadData();
    const entries = data.filter(
      (e) => e.name.toLowerCase() === name.toLowerCase()
    );
    if (entries.length === 0) {
      return { content: [{ type: "text", text: `${name} ki koi entry nahi mili.` }] };
    }
    const total = entries.reduce((sum, e) => sum + e.pieces * e.rate, 0);
    return {
      content: [{ type: "text", text: `${name} ka total payment: Rs. ${total} (${entries.length} entries)` }],
    };
  }
);

// 4. TOOL #3: Profit report
server.tool(
  "profit_report",
  "Sab items ka profit report do: (sellingRate - rate) x pieces",
  {},
  async () => {
    const data = loadData();
    const lines = data.map(
      (e) => `${e.item} (${e.name}): (${e.sellingRate} - ${e.rate}) x ${e.pieces} = Rs. ${(e.sellingRate - e.rate) * e.pieces}`
    );
    const totalProfit = data.reduce((s, e) => s + (e.sellingRate - e.rate) * e.pieces, 0);
    lines.push(`\nTOTAL PROFIT: Rs. ${totalProfit}`);
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);

// 5. Server ko chalao
const transport = new StdioServerTransport();
await server.connect(transport);
console.error("Ledger MCP server chal raha hai...");