import { getTopWorkers } from "@/lib/ledger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const workers = await getTopWorkers(8);
    return Response.json({ workers });
  } catch (err) {
    console.error("[LedgerFlow workers] failed to load workers:", err);
    return Response.json({ error: "Failed to load workers" }, { status: 500 });
  }
}
