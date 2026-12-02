import { NextRequest, NextResponse } from "next/server";

export const maxDuration = 60;
export const dynamic = "force-dynamic";

/**
 * GET /api/debug/ghl?path=/conversations/search?locationId=…&limit=5[&version=2021-04-15]
 * CRON_SECRET-protected raw GoHighLevel API probe (read-only GETs only).
 * Returns status + body (token redacted, body capped) so call-message
 * shapes (duration/recording fields) can be inspected directly.
 */
export async function GET(req: NextRequest) {
  const auth = req.headers.get("authorization");
  if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const token = process.env.GHL_API_TOKEN;
  if (!token) return NextResponse.json({ error: "GHL_API_TOKEN not set" }, { status: 500 });
  const path = req.nextUrl.searchParams.get("path");
  if (!path || !path.startsWith("/")) return NextResponse.json({ error: "path required (must start with /)" }, { status: 400 });
  const version = req.nextUrl.searchParams.get("version") ?? "2021-04-15";
  const cap = Math.min(Number(req.nextUrl.searchParams.get("cap") ?? 12000), 60000);
  try {
    const resp = await fetch(`https://services.leadconnectorhq.com${path}`, {
      headers: { Authorization: `Bearer ${token}`, Version: version, Accept: "application/json" },
    });
    const ct = resp.headers.get("content-type") ?? "";
    const text = ct.includes("json") || ct.includes("text")
      ? (await resp.text()).replace(new RegExp(token, "g"), "***").slice(0, cap)
      : `<binary ${ct}, ${(await resp.arrayBuffer()).byteLength} bytes>`;
    return NextResponse.json({ path, status: resp.status, contentType: ct, body: text });
  } catch (err: any) {
    return NextResponse.json({ path, status: "ERR", body: String(err?.message ?? err).slice(0, 200) });
  }
}
