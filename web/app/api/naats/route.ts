import { readdir } from "fs/promises";
import path from "path";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const dir = path.join(process.cwd(), "public", "naats");
  let files: string[] = [];
  try {
    const entries = await readdir(dir);
    files = entries.filter((f) => f.toLowerCase().endsWith(".mp4")).sort();
  } catch {
    files = [];
  }
  return Response.json({ files });
}
