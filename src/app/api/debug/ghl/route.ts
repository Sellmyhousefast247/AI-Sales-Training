import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/lib/supabase/server";
import { sweepGhlCalls } from "@/lib/integrations/ghl-sweep";

export const maxDuration = 120;
export const dynamic = "force-dynamic";

/**
 * GET /api/debug/ghl?path=/conversations/search?locationId=…&limit=5[&version=2021-04-15]
 * CRON_SECRET-protected raw GoHighLevel API probe (read-only GETs only).
 * Returns status + body (token redacted, body capped) so call-message
 * shapes (duration/recording fields) can be inspected directly.
 *
 * GET /api/debug/ghl?sweep=1&hours=24[&minSeconds=900][&until=<iso>]
 * Read-only sweep of GHL's own call log: per-user dial counts and every call
 * at/above minSeconds, each cross-checked against the app ("did the dialer
 * see a long call the app didn't?"). Successor to the WAVV sweep.
 */
export async function GET(req: NextRequest) {
  const auth = req.headers.get("authorization");
  if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const token = process.env.GHL_API_TOKEN;
  if (!token) return NextResponse.json({ error: "GHL_API_TOKEN not set" }, { status: 500 });
  if (req.nextUrl.searchParams.get("sweep")) {
    const sp = req.nextUrl.searchParams;
    const admin = createSupabaseAdminClient();
    const { data: integ } = await admin
      .from("integrations")
      .select("company_id, config_json")
      .eq("provider", "gohighlevel")
      .eq("is_active", true)
      .limit(1)
      .maybeSingle();
    const locationId = (integ?.config_json as any)?.ghl_location_id ?? process.env.GHL_LOCATION_ID;
    if (!integ || !locationId) return NextResponse.json({ error: "GoHighLevel integration/location not configured" }, { status: 400 });
    const untilMs = sp.get("until") ? new Date(String(sp.get("until"))).getTime() : Date.now();
    const hours = Number(sp.get("hours") ?? 24);
    const sinceMs = sp.get("since") ? new Date(String(sp.get("since"))).getTime() : untilMs - hours * 3600_000;
    try {
      const sw = await sweepGhlCalls(
        admin,
        { token, locationId, companyId: integ.company_id },
        { sinceMs, untilMs, minSeconds: Number(sp.get("minSeconds") ?? 900), deadlineMs: 100_000 }
      );
      return NextResponse.json(sw);
    } catch (err: any) {
      return NextResponse.json({ error: String(err?.message ?? err).slice(0, 300) }, { status: 502 });
    }
  }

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
