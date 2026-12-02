import Link from "next/link";
import { redirect } from "next/navigation";
import { getCurrentProfile } from "@/lib/queries";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { TierBadge } from "@/components/TierBadge";
import { formatScore } from "@/lib/utils";
import type { Tier } from "@/lib/types";
import { AddRepForm } from "./AddRepForm";
import { RepRowActions } from "./RepRowActions";

export const dynamic = "force-dynamic";

export default async function RepsPage() {
  const profile = await getCurrentProfile();
  if (!profile?.company_id) redirect("/login");
  const canManage = profile.role === "company_admin" || profile.role === "manager" || profile.role === "super_admin";

  const supabase = await createSupabaseServerClient();
  const { data } = await supabase
    .from("reps")
    .select("id, full_name, current_tier, current_avg_score, is_active, role_title, rep_aliases (provider, alias)")
    .eq("company_id", profile.company_id)
    .is("deleted_at", null)
    .order("full_name");
  const all = (data ?? []) as any[];
  const reps = all.filter((r) => r.is_active);
  const former = all.filter((r) => !r.is_active);
  const ghlLinked = (r: any) =>
    (r.rep_aliases ?? []).some((a: any) => a.provider === "gohighlevel" && !String(a.alias).includes("@"));

  const Row = ({ r }: { r: any }) => (
    <tr className="hover:bg-ink-50">
      <td className="px-4 py-3 font-medium">
        <Link href={`/reps/${r.id}`} className="hover:underline">{r.full_name}</Link>
      </td>
      <td className="px-4 py-3"><TierBadge tier={(r.current_tier ?? 1) as Tier} /></td>
      <td className="px-4 py-3 text-right font-mono tabular-nums">
        {r.current_avg_score != null ? formatScore(Number(r.current_avg_score)) : "—"}
      </td>
      <td className="px-4 py-3 text-xs">
        {ghlLinked(r) ? (
          <span className="text-emerald-600" title="Calls from this GoHighLevel user attribute to the rep">● GHL linked</span>
        ) : (
          <span className="text-ink-400" title="Will auto-link by name/email on the first scored call">○ not linked</span>
        )}
      </td>
      <td className="px-4 py-3 text-right">
        <span className="inline-flex items-center gap-4">
          {canManage ? <RepRowActions repId={r.id} isActive={!!r.is_active} name={r.full_name} /> : null}
          <Link href={`/reps/${r.id}`} className="text-ink-500 hover:text-ink-900">View →</Link>
        </span>
      </td>
    </tr>
  );

  return (
    <div className="space-y-6 p-8">
      <header className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Reps</h1>
      </header>

      {canManage ? <AddRepForm /> : null}

      <div className="overflow-hidden rounded-lg border border-ink-200 bg-white">
        <table className="w-full text-sm">
          <thead className="bg-ink-50 text-left text-xs uppercase tracking-wide text-ink-500">
            <tr>
              <th className="px-4 py-3">Name</th>
              <th className="px-4 py-3">Tier</th>
              <th className="px-4 py-3 text-right">Avg score</th>
              <th className="px-4 py-3">Dialer</th>
              <th className="px-4 py-3"></th>
            </tr>
          </thead>
          <tbody className="divide-y divide-ink-100">
            {reps.map((r) => <Row key={r.id} r={r} />)}
            {reps.length === 0 && (
              <tr><td colSpan={5} className="px-4 py-12 text-center text-ink-500">No reps yet.</td></tr>
            )}
          </tbody>
        </table>
      </div>

      {former.length > 0 && (
        <details className="rounded-lg border border-ink-200 bg-white">
          <summary className="cursor-pointer px-4 py-3 text-sm text-ink-500">
            Former reps ({former.length}) — history kept, hidden from leaderboards
          </summary>
          <table className="w-full text-sm">
            <tbody className="divide-y divide-ink-100 border-t border-ink-100">
              {former.map((r) => <Row key={r.id} r={r} />)}
            </tbody>
          </table>
        </details>
      )}
    </div>
  );
}
