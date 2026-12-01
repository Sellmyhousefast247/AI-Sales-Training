import { NextRequest, NextResponse } from "next/server";
import { createSupabaseAdminClient } from "@/lib/supabase/server";
import { MAX_AUTO_SCORING_ATTEMPTS } from "@/lib/scoring/run-scoring";
import { healthToken } from "@/lib/health/token";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

/**
 * GET /api/health — public liveness ping (db ok?).
 * GET /api/health?token=<derived> — read-only pipeline health for the
 * twice-daily "are any leads stuck?" check.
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
  const ok = stuckScoring.length === 0 && stuckTranscribing.length === 0;

  return NextResponse.json({
    ok,
    checked_at: new Date(now).toISOString(),
    summary: ok
      ? "All clear — no stuck leads."
      : `${stuckScoring.length} call(s) waiting on scoring, ${stuckTranscribing.length} waiting on transcription.`,
    scored_last_24h: recentScores?.length ?? 0,
    last_score_at: lastScoreAt,
    last_call_ingested: lastCall
      ? { seller: lastCall.seller_name, call_time: lastCall.call_datetime, ingested_at: lastCall.created_at }
      : null,
    stuck_scoring: stuckScoring,
    stuck_transcribing: stuckTranscribing,
    hints: {
      rescore: "POST /api/calls/score {call_id, force:true} (signed-in admin) — a manual re-score resets the attempt counter.",
      exhausted: "attempts_exhausted=true means the automatic retries gave up; open the call page and press Retry, or re-score manually.",
    },
  });
}
