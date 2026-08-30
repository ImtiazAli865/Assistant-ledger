import { getStats } from "@/lib/ledger";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const stats = await getStats();
    return Response.json(stats);
  } catch (err) {
    console.error("[LedgerFlow stats] failed to load stats:", err);
    return Response.json({ error: "Failed to load stats" }, { status: 500 });
  }
}
