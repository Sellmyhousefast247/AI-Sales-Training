import type { SupabaseClient } from "@supabase/supabase-js";
import { ghlJson, listGhlUsers, type GhlClientOpts } from "./ghl-pull";

/**
 * "Did GoHighLevel see any long call the app didn't?" — a read-only sweep of
 * GHL-native call messages in a time window, aggregated per dialing user,
 * with every call at/above minSeconds cross-checked against the app's calls
 * table. Replaces the WAVV sweep now that all dialing is GHL telephony.
 */
export interface SweepLongCall {
  message_id: string;
  conversation_id: string;
  contact_id: string | null;
  contact_name: string | null;
  user_id: string | null;
  user_name: string | null;
  direction: string | null;
  status: string | null;
  started_at: string | null;
  seconds: number;
  in_app: null | { call_id: string; transcript_status: string | null; status: string | null; scored: boolean };
}

export interface SweepResult {
  since: string;
  until: string;
  min_seconds: number;
  scanned_conversations: number;
  call_messages: number;
  truncated: boolean;
  users: Record<string, { name: string | null; calls: number; answered: number; total_seconds: number; long_calls: number }>;
  long_calls: SweepLongCall[];
  missing_in_app: SweepLongCall[];
}

export async function sweepGhlCalls(
  admin: SupabaseClient,
  opts: GhlClientOpts & { companyId: string },
  win: { sinceMs: number; untilMs?: number; minSeconds?: number; deadlineMs?: number }
): Promise<SweepResult> {
  const sinceMs = win.sinceMs;
  const untilMs = win.untilMs ?? Date.now();
  const minSeconds = win.minSeconds ?? 900;
  const deadline = Date.now() + (win.deadlineMs ?? 80_000);
  const res: SweepResult = {
    since: new Date(sinceMs).toISOString(),
    until: new Date(untilMs).toISOString(),
    min_seconds: minSeconds,
    scanned_conversations: 0,
    call_messages: 0,
    truncated: false,
    users: {},
    long_calls: [],
    missing_in_app: [],
  };

  // Users first (names for the report); tolerate failure.
  const userNames = new Map<string, string | null>();
  try {
    for (const u of await listGhlUsers(opts)) userNames.set(u.id, u.name);
  } catch { /* names stay blank */ }

  // Conversations whose LAST message is a call, newest first.
  const convs: any[] = [];
  let after: number | null = null;
  for (let page = 0; page < 12; page++) {
    if (Date.now() > deadline) { res.truncated = true; break; }
    const qs = `locationId=${encodeURIComponent(opts.locationId)}&limit=100&lastMessageType=TYPE_CALL&sortBy=last_message_date&sort=desc${after ? `&startAfterDate=${after}` : ""}`;
    const s: any = await ghlJson(opts, `/conversations/search?${qs}`, "2021-04-15");
    const batch: any[] = s?.conversations ?? [];
    if (batch.length === 0) break;
    convs.push(...batch);
    const oldest = Number(batch[batch.length - 1]?.lastMessageDate ?? 0);
    if (!oldest || oldest < sinceMs) break;
    after = oldest;
  }

  const seen = new Set<string>();
  for (const c of convs) {
    if (Date.now() > deadline) { res.truncated = true; break; }
    const last = Number(c.lastMessageDate ?? 0);
    if (last && last < sinceMs) break;
    res.scanned_conversations++;
    let msgs: any[] = [];
    try {
      const m: any = await ghlJson(opts, `/conversations/${c.id}/messages?limit=40&type=TYPE_CALL`, "2021-04-15");
      msgs = m?.messages?.messages ?? m?.messages ?? [];
    } catch { continue; }
    for (const x of msgs) {
      if (!String(x.messageType ?? x.type ?? "").toUpperCase().includes("CALL")) continue;
      const id = String(x.id ?? "");
      if (!id || seen.has(id)) continue;
      const t = Date.parse(x.dateAdded);
      if (!Number.isFinite(t) || t < sinceMs || t > untilMs) continue;
      seen.add(id);
      res.call_messages++;
      const seconds = Number(x.meta?.call?.duration ?? 0) || 0;
      const uid = x.userId ? String(x.userId) : "(none)";
      const agg = (res.users[uid] ??= { name: userNames.get(uid) ?? null, calls: 0, answered: 0, total_seconds: 0, long_calls: 0 });
      agg.calls++;
      if (seconds > 0) agg.answered++;
      agg.total_seconds += seconds;
      if (seconds >= minSeconds) {
        agg.long_calls++;
        res.long_calls.push({
          message_id: id,
          conversation_id: String(c.id),
          contact_id: x.contactId ? String(x.contactId) : (c.contactId ?? null),
          contact_name: c.contactName ?? c.fullName ?? null,
          user_id: x.userId ?? null,
          user_name: userNames.get(uid) ?? null,
          direction: x.direction ?? null,
          status: x.status ?? null,
          started_at: new Date(t).toISOString(),
          seconds,
          in_app: null,
        });
      }
    }
  }

  // Cross-check every long call against the app (by GHL message id, then by
  // contact + start time within 8 minutes — the pull's own twin rule).
  if (res.long_calls.length > 0) {
    const ids = res.long_calls.map((l) => l.message_id);
    const { data: rows } = await admin
      .from("calls")
      .select("id, external_id, external_contact_id, call_datetime, transcript_status, scoring_status, scorecards!scorecards_call_id_fkey (is_current)")
      .eq("company_id", opts.companyId)
      .or(`external_id.in.(${ids.join(",")}),call_datetime.gte.${new Date(sinceMs - 10 * 60_000).toISOString()}`);
    const calls = (rows ?? []) as any[];
    for (const l of res.long_calls) {
      const hit =
        calls.find((r) => r.external_id === l.message_id) ??
        calls.find(
          (r) =>
            l.contact_id &&
            r.external_contact_id === l.contact_id &&
            Math.abs(new Date(r.call_datetime).getTime() - new Date(l.started_at as string).getTime()) < 8 * 60_000
        );
      if (hit) {
        l.in_app = {
          call_id: hit.id,
          transcript_status: hit.transcript_status ?? null,
          status: hit.scoring_status ?? null,
          scored: (hit.scorecards ?? []).some((s: any) => s.is_current),
        };
      } else {
        res.missing_in_app.push(l);
      }
    }
  }
  res.long_calls.sort((a, b) => String(b.started_at).localeCompare(String(a.started_at)));
  return res;
}

/** Cached sweep as stored in integrations.config_json.health_sweep. */
export interface CachedSweep {
  at: string;
  result: SweepResult;
}

const SWEEP_CACHE_MAX_LONG = 60;

/**
 * Run the 24h sweep and store it on the integration row so the health
 * endpoint can answer instantly (the live sweep takes 10-40 s, which is
 * longer than the scheduled monitor's fetch is willing to wait). Called
 * from the 5-minute pull cron when the cache is older than `maxAgeMin`.
 */
export async function refreshSweepCache(
  admin: SupabaseClient,
  integration: { id: string; company_id: string; config_json: any },
  opts: { token: string; locationId: string; deadlineMs?: number; maxAgeMin?: number }
): Promise<CachedSweep | null> {
  const cfg = (integration.config_json ?? {}) as Record<string, any>;
  const prev = cfg.health_sweep as CachedSweep | undefined;
  const maxAge = (opts.maxAgeMin ?? 50) * 60_000;
  if (prev?.at && Date.now() - new Date(prev.at).getTime() < maxAge) return prev;
  const result = await sweepGhlCalls(
    admin,
    { token: opts.token, locationId: opts.locationId, companyId: integration.company_id },
    { sinceMs: Date.now() - 24 * 3600_000, minSeconds: 900, deadlineMs: opts.deadlineMs ?? 40_000 }
  );
  const cached: CachedSweep = {
    at: new Date().toISOString(),
    result: {
      ...result,
      long_calls: result.long_calls.slice(0, SWEEP_CACHE_MAX_LONG),
      missing_in_app: result.missing_in_app.slice(0, SWEEP_CACHE_MAX_LONG),
    },
  };
  // Re-read config right before writing so a pull that finished meanwhile
  // (cursor/junk registry) is not clobbered.
  const { data: fresh } = await admin.from("integrations").select("config_json").eq("id", integration.id).maybeSingle();
  await admin
    .from("integrations")
    .update({ config_json: { ...((fresh?.config_json as any) ?? cfg), health_sweep: cached } })
    .eq("id", integration.id);
  return cached;
}
