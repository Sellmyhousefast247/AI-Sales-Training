import { createSupabaseAdminClient } from "@/lib/supabase/server";

/** Write provider aliases for a rep (idempotent). Admin client: aliases are a system concern. */
export async function upsertRepAliases(
  companyId: string,
  repId: string,
  provider: string,
  aliases: Array<string | null | undefined>
) {
  const admin = createSupabaseAdminClient();
  const rows = [...new Set(aliases.map((a) => (a ?? "").trim()).filter(Boolean))].map((alias) => ({
    company_id: companyId,
    provider,
    alias: alias.includes("@") ? alias.toLowerCase() : alias,
    rep_id: repId,
  }));
  if (rows.length === 0) return null;
  // A GHL identity belongs to exactly one rep: re-point any alias that already
  // exists (e.g. an auto-created rep being merged into the real one).
  const { error } = await admin.from("rep_aliases").upsert(rows, { onConflict: "company_id,provider,alias" });
  return error?.message ?? null;
}

