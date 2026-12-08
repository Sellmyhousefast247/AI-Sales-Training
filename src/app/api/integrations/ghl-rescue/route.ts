import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { createSupabaseAdminClient } from "@/lib/supabase/server";
import { getCurrentProfile } from "@/lib/queries";
import { findGhlContactId, rescueGhlContact } from "@/lib/integrations/ghl-rescue";

export const maxDuration = 300;
export const dynamic = "force-dynamic";

const Body = z
  .object({
    contact_id: z.string().min(8).max(64).optional(),
    query: z.string().min(3).max(120).optional(),
    hours: z.number().int().min(1).max(336).optional(),
    min_seconds: z.number().int().min(300).max(3600).optional(),
  })
  .refine((b) => b.contact_id || b.query, { message: "contact_id or query is required" });

/**
 * POST /api/integrations/ghl-rescue — admin-only, signed-in recovery for one
 * contact's calls: probes every call message in the contact's GHL
 * conversations for a recording or GHL transcription and ingests + scores
 * qualifying calls the pull missed. Read-only against GHL; idempotent here.
 */
export async function POST(req: NextRequest) {
  const profile = await getCurrentProfile();
  if (!profile?.company_id || !["company_admin", "manager", "super_admin"].includes(profile.role)) {
    return NextResponse.json({ error: { code: "unauthorized", message: "Admin only" } }, { status: 401 });
  }
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: { code: "validation_failed", message: parsed.error.message } }, { status: 400 });
  }
  const admin = createSupabaseAdminClient();
  const { data: integration } = await admin
    .from("integrations")
    .select("*")
    .eq("company_id", profile.company_id)
    .eq("provider", "gohighlevel")
    .maybeSingle();
  if (!integration) {
    return NextResponse.json({ error: { code: "not_found", message: "No GoHighLevel integration" } }, { status: 404 });
  }
  let contactId = parsed.data.contact_id ?? null;
  if (!contactId && parsed.data.query) {
    const found = await findGhlContactId(integration, parsed.data.query).catch(() => null);
    if (!found) {
      return NextResponse.json(
        { error: { code: "not_found", message: `No GHL contact matches "${parsed.data.query}"` } },
        { status: 404 }
      );
    }
    contactId = found.id;
  }
  const report = await rescueGhlContact(admin, integration, contactId!, {
    hours: parsed.data.hours,
    minSeconds: parsed.data.min_seconds,
  });
  return NextResponse.json(report, { status: report.ok ? 200 : 500 });
}
