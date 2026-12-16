import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/lib/supabase/server";
import { MAX_AUTO_SCORING_ATTEMPTS } from "@/lib/scoring/run-scoring";
import { healthToken } from "@/lib/health/token";
import { sweepGhlCalls, type CachedSweep, type SweepResult } from "@/lib/integrations/ghl-sweep";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * GET /api/health — public liveness ping (db ok?).
 * GET /api/health?token=<derived> — read-only pipeline health for the
 * twice-daily "are any leads stuck?" check.
 *
 * Add &ghl=1 to also sweep GoHighLevel's own call log for the last 24h and
 * report any 15-min+ call the app never ingested (plus per-rep dial counts).
 *
 * Auth: a token DERIVED from CRON_SECRET (sha256 of CRON_SECRET + ":health")
 * so a monitor can hold a URL that reveals nothing else and can change
 * nothing. Accepts ?token= (query) or Authorization: Bearer <derived>.
 */
const STUCK_TRANSCRIBE_MIN = 45;   // transcript pending/transcribing longer than this = stuck
const STUCK_SCORING_MIN = 20;      // scoring_status "scoring" longer than this = stuck

export async function GET(req: NextRequest) {
  const expected = healthToken();
  const given =
    req.nextUrl.searchParams.get("token") ??
    (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
  const admin = createSupabaseAdminClient();

  // No/invalid token → the original lightweight liveness ping (public).
  if (!expected || given !== expected) {
    try {
      const { error } = await admin.from("companies").select("id", { count: "exact", head: true });
      if (error) throw error;
      return NextResponse.json({ ok: true, db: "ok", time: new Date().toISOString() });
    } catch (err: any) {
      return NextResponse.json({ ok: false, error: err.message }, { status: 503 });
    }
  }

  const now = Date.now();
  const since24h = new Date(now - 24 * 3600_000).toISOString();
  const since7d = new Date(now - 7 * 24 * 3600_000).toISOString();

  const [{ data: unscored }, { data: notTranscribed }, { data: recentScores }, { data: lastCall }] =
    await Promise.all([
      // Transcript is ready but no current scorecard yet.
      admin
        .from("calls")
        .select("id, seller_name, call_datetime, created_at, scoring_status, scoring_attempts, recording_duration_sec, reps:rep_id(full_name)")
        .eq("transcript_status", "ready")
        .in("scoring_status", ["pending", "failed", "scoring"])
        .gte("call_datetime", since7d)
        .order("call_datetime", { ascending: false })
        .limit(25),
      // Audio attached but transcript never completed.
      admin
        .from("calls")
        .select("id, seller_name, call_datetime, created_at, transcript_status, recording_duration_sec, reps:rep_id(full_name)")
        .in("transcript_status", ["pending", "transcribing", "failed"])
        .not("recording_path", "is", null)
        .gte("call_datetime", since7d)
        .order("call_datetime", { ascending: false })
        .limit(25),
      admin
        .from("scorecards")
        .select("created_at")
        .eq("is_current", true)
        .gte("created_at", since24h)
        .order("created_at", { ascending: false })
        .limit(200),
      admin
        .from("calls")
        .select("call_datetime, created_at, seller_name")
        .order("created_at", { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);

  const ageMin = (iso: string) => Math.round((now - new Date(iso).getTime()) / 60_000);
  const repName = (r: any) => r?.reps?.full_name ?? (Array.isArray(r?.reps) ? r.reps[0]?.full_name : null) ?? "?";

  const stuckScoring = (unscored ?? [])
    .filter((c: any) => {
      // Freshly ingested calls are allowed a few minutes to score.
      if (c.scoring_status === "scoring" && ageMin(c.created_at) < STUCK_SCORING_MIN) return false;
      if (c.scoring_status === "pending" && ageMin(c.created_at) < STUCK_SCORING_MIN) return false;
      return true;
    })
    .map((c: any) => ({
      id: c.id,
      seller: c.seller_name,
      rep: repName(c),
      call_time: c.call_datetime,
      minutes: c.recording_duration_sec ? Math.round(c.recording_duration_sec / 60) : null,
      status: c.scoring_status,
      attempts: c.scoring_attempts ?? 0,
      attempts_exhausted: (c.scoring_attempts ?? 0) >= MAX_AUTO_SCORING_ATTEMPTS,
      waiting_minutes: ageMin(c.created_at),
    }));

  const stuckTranscribing = (notTranscribed ?? [])
    .filter((c: any) => ageMin(c.created_at) >= STUCK_TRANSCRIBE_MIN)
    .map((c: any) => ({
      id: c.id,
      seller: c.seller_name,
      rep: repName(c),
      call_time: c.call_datetime,
      minutes: c.recording_duration_sec ? Math.round(c.recording_duration_sec / 60) : null,
      transcript_status: c.transcript_status,
      waiting_minutes: ageMin(c.created_at),
    }));

  const lastScoreAt = recentScores?.[0]?.created_at ?? null;

  // Optional: what did the dialer itself see? Any long call GHL logged 45+
  // minutes ago that the app has no row for is a missed lead.
  let ghl: null | {
    sweep_at?: string;
    sweep_age_minutes?: number | null;
    scanned_conversations: number;
    call_messages: number;
    truncated: boolean;
    by_user: Array<{ user: string; calls: number; answered: number; talk_minutes: number; long_calls: number }>;
    long_calls: SweepResult["long_calls"];
    missing_in_app: SweepResult["missing_in_app"];
    by_number?: SweepResult["by_number"];
    /** GHL numbers whose every long call went missing — recording is probably off for them. */
    suspect_numbers?: string[];
    error?: string;
  } = null;
  if (req.nextUrl.searchParams.get("ghl")) {
    const { data: integ } = await admin
      .from("integrations")
      .select("company_id, config_json")
      .eq("provider", "gohighlevel")
      .eq("is_active", true)
      .limit(1)
      .maybeSingle();
    const token = process.env.GHL_API_TOKEN;
    const locationId = (integ?.config_json as any)?.ghl_location_id ?? process.env.GHL_LOCATION_ID;
    if (integ && token && locationId) {
      try {
        // The 5-minute pull cron keeps a sweep cached on the integration row;
        // serve it (instant) unless it is missing/older than 3h — the monitor's
        // fetch times out on a live sweep. ?ghl=live forces a fresh sweep.
        const cached = (integ.config_json as any)?.health_sweep as CachedSweep | undefined;
        const cacheAgeMin = cached?.at ? Math.round((now - new Date(cached.at).getTime()) / 60_000) : null;
        const useCache = req.nextUrl.searchParams.get("ghl") !== "live" && cached && cacheAgeMin != null && cacheAgeMin <= 180;
        const sw = useCache
          ? cached!.result
          : await sweepGhlCalls(
              admin,
              { token, locationId, companyId: integ.company_id },
              { sinceMs: now - 24 * 3600_000, minSeconds: 900, deadlineMs: 70_000 }
            );
        ghl = {
          sweep_at: useCache ? cached!.at : new Date(now).toISOString(),
          sweep_age_minutes: useCache ? cacheAgeMin : 0,
          scanned_conversations: sw.scanned_conversations,
          call_messages: sw.call_messages,
          truncated: sw.truncated,
          by_user: Object.entries(sw.users)
            .map(([id, u]) => ({ user: u.name ?? id, calls: u.calls, answered: u.answered, talk_minutes: Math.round(u.total_seconds / 60), long_calls: u.long_calls }))
            .sort((a, b) => b.calls - a.calls),
          long_calls: sw.long_calls,
          // Give the 5-minute pull a fair window before calling a call "missed".
          missing_in_app: sw.missing_in_app.filter(
            (l) => new Date(sw.until).getTime() - new Date(l.started_at as string).getTime() > 45 * 60_000
          ),
          by_number: sw.by_number,
          suspect_numbers: sw.suspect_numbers ?? [],
        };
        // A number only counts as suspect once one of its missing calls is
        // old enough to be reported — otherwise a 10-minute-old call would
        // flag a perfectly good number.
        const reportedNumbers = new Set(ghl.missing_in_app.map((l) => (l.direction === "inbound" ? l.to_number : l.from_number)));
        ghl.suspect_numbers = (ghl.suspect_numbers ?? []).filter((n) => reportedNumbers.has(n));
      } catch (err: any) {
        ghl = { scanned_conversations: 0, call_messages: 0, truncated: false, by_user: [], long_calls: [], missing_in_app: [], error: String(err?.message ?? err).slice(0, 200) };
      }
    } else {
      ghl = { scanned_conversations: 0, call_messages: 0, truncated: false, by_user: [], long_calls: [], missing_in_app: [], error: "GoHighLevel not configured" };
    }
  }

  const missed = ghl?.missing_in_app.length ?? 0;
  const ok = stuckScoring.length === 0 && stuckTranscribing.length === 0 && missed === 0 && !ghl?.error;

  return NextResponse.json({
    ok,
    checked_at: new Date(now).toISOString(),
    summary: ok
      ? "All clear — no stuck leads."
      : [
          `${stuckScoring.length} call(s) waiting on scoring, ${stuckTranscribing.length} waiting on transcription`,
          missed ? `${missed} long call(s) in GoHighLevel never reached the app` : null,
          ghl?.suspect_numbers?.length
            ? `call recording looks OFF for GHL number(s) ${ghl.suspect_numbers.join(", ")} — every long call dialed from them is missing; turn on Call Recording for those numbers in GoHighLevel phone settings`
            : null,
          ghl?.error ? `GoHighLevel sweep failed: ${ghl.error}` : null,
        ].filter(Boolean).join("; ") + ".",
    scored_last_24h: recentScores?.length ?? 0,
    last_score_at: lastScoreAt,
    last_call_ingested: lastCall
      ? { seller: lastCall.seller_name, call_time: lastCall.call_datetime, ingested_at: lastCall.created_at }
      : null,
    stuck_scoring: stuckScoring,
    stuck_transcribing: stuckTranscribing,
    ghl,
    hints: {
      rescore: "POST /api/calls/score {call_id, force:true} (signed-in admin) — a manual re-score resets the attempt counter.",
      exhausted: "attempts_exhausted=true means the automatic retries gave up; open the call page and press Retry, or re-score manually.",
    },
  });
}
