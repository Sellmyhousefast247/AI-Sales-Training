"use client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";

export interface GhlUserOption {
  id: string;
  name: string | null;
  email: string | null;
  rep_id: string | null;
  rep_name: string | null;
  rep_active: boolean | null;
}

export function AddRepForm() {
  const router = useRouter();
  const [name, setName] = useState("");
  const [ghlUserId, setGhlUserId] = useState("");
  const [users, setUsers] = useState<GhlUserOption[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    fetch("/api/integrations/ghl-users")
      .then((r) => (r.ok ? r.json() : { users: [] }))
      .then((j) => setUsers(j.users ?? []))
      .catch(() => setUsers([]));
  }, []);

  // Picking a GHL user pre-fills the name so a new hire is one click.
  function onPickUser(id: string) {
    setGhlUserId(id);
    const u = users?.find((x) => x.id === id);
    if (u?.name && !name.trim()) setName(u.name);
  }

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true); setErr(null);
    const u = users?.find((x) => x.id === ghlUserId);
    const res = await fetch("/api/reps", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        full_name: name.trim(),
        ghl_user_id: ghlUserId || null,
        email: u?.email ?? null,
      }),
    });
    setBusy(false);
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      setErr(j.error?.message ?? "Failed to add rep");
      return;
    }
    setName("");
    setGhlUserId("");
    router.refresh();
  }

  const unlinked = (users ?? []).filter((u) => !u.rep_id || u.rep_active === false);

  return (
    <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-3 rounded-lg border border-ink-200 bg-white p-4">
      <label className="flex-1 min-w-60">
        <div className="text-xs font-medium uppercase tracking-wide text-ink-500">Add rep</div>
        <input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Full name"
          className="mt-1 w-full rounded-md border border-ink-300 px-3 py-2 text-sm"
        />
      </label>
      <label className="flex-1 min-w-60">
        <div className="text-xs font-medium uppercase tracking-wide text-ink-500">GoHighLevel user (calls attribute to)</div>
        <select
          value={ghlUserId}
          onChange={(e) => onPickUser(e.target.value)}
          className="mt-1 w-full rounded-md border border-ink-300 px-3 py-2 text-sm"
        >
          <option value="">{users == null ? "Loading…" : "Not linked yet (auto-links on first call)"}</option>
          {unlinked.map((u) => (
            <option key={u.id} value={u.id}>
              {u.name ?? u.id}{u.email ? ` — ${u.email}` : ""}
            </option>
          ))}
        </select>
      </label>
      <button disabled={busy || !name.trim()} className="rounded-md bg-ink-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50">
        {busy ? "Adding…" : "Add rep"}
      </button>
      {err ? <div className="basis-full text-sm text-red-600">{err}</div> : null}
      <div className="basis-full text-xs text-ink-400">
        Every call the linked GoHighLevel user places shows up under this rep. A rep without a link is matched by
        name/email automatically the first time one of their calls is scored.
      </div>
    </form>
  );
}
