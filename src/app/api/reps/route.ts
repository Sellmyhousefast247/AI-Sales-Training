import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { upsertRepAliases } from "@/lib/reps/aliases";
import { getCurrentProfile } from "@/lib/queries";

const Body = z.object({
  full_name: z.string().min(1),
  team_id: z.string().uuid().optional().nullable(),
  role_title: z.string().optional().nullable(),
  hire_date: z.string().optional().nullable(),
  user_id: z.string().uuid().optional().nullable(),
  /** GoHighLevel user id — calls placed by this GHL user attribute to the rep. */
  ghl_user_id: z.string().min(1).optional().nullable(),
  /** Rep's email (GHL login) — second attribution key, stored lowercased. */
  email: z.string().email().optional().nullable(),
});

function canManage(profile: any) {
  return !!profile?.company_id && ["company_admin", "manager", "super_admin"].includes(profile.role);
}

export async function GET() {
  const profile = await getCurrentProfile();
  if (!profile?.company_id) return NextResponse.json({ error: { code: "unauthorized", message: "Not signed in" } }, { status: 401 });

  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("reps")
    .select("id, full_name, role_title, current_tier, current_avg_score, is_active, rep_aliases (provider, alias)")
    .eq("company_id", profile.company_id)
    .is("deleted_at", null)
    .order("full_name");

  if (error) return NextResponse.json({ error: { code: "internal", message: error.message } }, { status: 500 });
  return NextResponse.json({ data });
}

export async function POST(req: NextRequest) {
  const profile = await getCurrentProfile();
  if (!profile?.company_id) return NextResponse.json({ error: { code: "unauthorized", message: "Not signed in" } }, { status: 401 });
  if (!canManage(profile)) {
    return NextResponse.json({ error: { code: "forbidden", message: "Manager+ required" } }, { status: 403 });
  }

  const parsed = Body.safeParse(await req.json());
  if (!parsed.success) {
    return NextResponse.json({ error: { code: "validation_failed", message: parsed.error.message } }, { status: 400 });
  }
  const { ghl_user_id, email, ...rep } = parsed.data;
  const supabase = await createSupabaseServerClient();
  const { data, error } = await supabase
    .from("reps")
    .insert({ ...rep, company_id: profile.company_id })
    .select("id")
    .single();

  if (error) return NextResponse.json({ error: { code: "internal", message: error.message } }, { status: 500 });
  const aliasErr = await upsertRepAliases(profile.company_id, data.id, "gohighlevel", [ghl_user_id, email]);
  return NextResponse.json({ rep_id: data.id, alias_error: aliasErr });
}
