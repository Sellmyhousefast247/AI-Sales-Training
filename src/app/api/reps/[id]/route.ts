import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseAdminClient, createSupabaseServerClient } from "@/lib/supabase/server";
import { getCurrentProfile } from "@/lib/queries";
import { upsertRepAliases } from "@/lib/reps/aliases";

const Patch = z.object({
  full_name: z.string().min(1).optional(),
  role_title: z.string().nullable().optional(),
  /** false = rep left the team: hidden from lists/leaderboards, history kept. */
  is_active: z.boolean().optional(),
  ghl_user_id: z.string().min(1).nullable().optional(),
  email: z.string().email().nullable().optional(),
});

/**
 * PATCH /api/reps/[id] — rename, deactivate/reactivate, or (re)link a rep to
 * their GoHighLevel user so their calls attribute correctly.
 */
export async function PATCH(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  const profile = await getCurrentProfile();
  if (!profile?.company_id) return NextResponse.json({ error: { code: "unauthorized", message: "Not signed in" } }, { status: 401 });
  if (!["company_admin", "manager", "super_admin"].includes(profile.role)) {
    return NextResponse.json({ error: { code: "forbidden", message: "Manager+ required" } }, { status: 403 });
  }
  const parsed = Patch.safeParse(await req.json());
  if (!parsed.success) {
    return NextResponse.json({ error: { code: "validation_failed", message: parsed.error.message } }, { status: 400 });
  }
  const { ghl_user_id, email, ...fields } = parsed.data;

  const supabase = await createSupabaseServerClient();
  const { data: rep } = await supabase
    .from("reps")
    .select("id, company_id")
    .eq("id", id)
    .maybeSingle();
  if (!rep || rep.company_id !== profile.company_id) {
    return NextResponse.json({ error: { code: "not_found", message: "Rep not found" } }, { status: 404 });
  }

  if (Object.keys(fields).length > 0) {
    const { error } = await supabase.from("reps").update(fields).eq("id", id);
    if (error) return NextResponse.json({ error: { code: "internal", message: error.message } }, { status: 500 });
  }

  // Relinking: a GHL user maps to one rep, so drop this rep's old GHL aliases
  // first when a new user id is given (null = unlink).
  if (ghl_user_id !== undefined) {
    const admin = createSupabaseAdminClient();
    await admin
      .from("rep_aliases")
      .delete()
      .eq("company_id", profile.company_id)
      .eq("provider", "gohighlevel")
      .eq("rep_id", id)
      .not("alias", "like", "%@%");
  }
  const aliasErr = await upsertRepAliases(profile.company_id, id, "gohighlevel", [ghl_user_id, email]);
  if (aliasErr) return NextResponse.json({ error: { code: "internal", message: aliasErr } }, { status: 500 });
  return NextResponse.json({ ok: true });
}
