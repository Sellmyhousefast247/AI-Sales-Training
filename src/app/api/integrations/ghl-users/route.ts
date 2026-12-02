import { NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/lib/supabase/server";
import { getCurrentProfile } from "@/lib/queries";
import { listGhlUsers } from "@/lib/integrations/ghl-pull";

export const dynamic = "force-dynamic";

/**
 * GET /api/integrations/ghl-users — the GoHighLevel users on the connected
 * location, each with the rep they currently map to (if any). Feeds the
 * "link to GHL user" picker on the Reps page.
 */
export async function GET() {
  const profile = await getCurrentProfile();
  if (!profile?.company_id || !["company_admin", "manager", "super_admin"].includes(profile.role)) {
    return NextResponse.json({ error: { code: "unauthorized", message: "Manager+ required" } }, { status: 401 });
  }
  const admin = createSupabaseAdminClient();
  const { data: integration } = await admin
    .from("integrations")
    .select("id, config_json")
    .eq("company_id", profile.company_id)
    .eq("provider", "gohighlevel")
    .maybeSingle();
  const token = process.env.GHL_API_TOKEN;
  const locationId = (integration?.config_json as any)?.ghl_location_id ?? process.env.GHL_LOCATION_ID;
  if (!token || !locationId) {
    return NextResponse.json({ error: { code: "not_configured", message: "GoHighLevel is not connected" } }, { status: 400 });
  }
  try {
    const [users, { data: aliases }] = await Promise.all([
      listGhlUsers({ token, locationId }),
      admin
        .from("rep_aliases")
        .select("alias, rep_id, reps:rep_id (full_name, is_active)")
        .eq("company_id", profile.company_id)
        .eq("provider", "gohighlevel"),
    ]);
    const byAlias = new Map<string, any>((aliases ?? []).map((a: any) => [String(a.alias).toLowerCase(), a]));
    const rows = users
      .map((u) => {
        const a = byAlias.get(u.id.toLowerCase()) ?? (u.email ? byAlias.get(u.email) : undefined);
        return {
          id: u.id,
          name: u.name,
          email: u.email,
          rep_id: a?.rep_id ?? null,
          rep_name: a?.reps?.full_name ?? null,
          rep_active: a?.reps?.is_active ?? null,
        };
      })
      .sort((a, b) => String(a.name ?? "").localeCompare(String(b.name ?? "")));
    return NextResponse.json({ users: rows });
  } catch (err: any) {
    return NextResponse.json({ error: { code: "ghl_error", message: String(err?.message ?? err).slice(0, 200) } }, { status: 502 });
  }
}
