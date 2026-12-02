"use client";
import { useState } from "react";
import { useRouter } from "next/navigation";

/** Deactivate (rep left) / reactivate a rep. History and scorecards are kept. */
export function RepRowActions({ repId, isActive, name }: { repId: string; isActive: boolean; name: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [confirm, setConfirm] = useState(false);

  async function setActive(next: boolean) {
    setBusy(true);
    const res = await fetch(`/api/reps/${repId}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ is_active: next }),
    });
    setBusy(false);
    setConfirm(false);
    if (res.ok) router.refresh();
  }

  if (!isActive) {
    return (
      <button onClick={() => setActive(true)} disabled={busy} className="text-xs text-ink-500 hover:text-ink-900 disabled:opacity-50">
        {busy ? "…" : "Reactivate"}
      </button>
    );
  }
  if (confirm) {
    return (
      <span className="inline-flex items-center gap-2 text-xs">
        <span className="text-ink-500">Remove {name.split(" ")[0]} from the team?</span>
        <button onClick={() => setActive(false)} disabled={busy} className="rounded bg-red-600 px-2 py-1 font-medium text-white disabled:opacity-50">
          {busy ? "…" : "Yes, deactivate"}
        </button>
        <button onClick={() => setConfirm(false)} className="text-ink-500 hover:text-ink-900">Cancel</button>
      </span>
    );
  }
  return (
    <button onClick={() => setConfirm(true)} className="text-xs text-ink-400 hover:text-red-600" title="Rep left the team — keeps all history">
      Deactivate
    </button>
  );
}
