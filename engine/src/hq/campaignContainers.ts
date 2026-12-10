// Which "Active" campaign records are only containers (no imports: Ada's brief uses it too without pulling HQ in).
/**
 * A "main" campaign record that sends through its parts (Alex 2026-12-10: "39 live" was 30 real campaigns): Active,
 * nothing sent on it, and another live record named "<its name> - Direct Emails" / "- Generic Emails". It is left out
 * of every live count so a campaign never counts twice. Pure.
 */
export function containerIds(rows: { id: string; name: string; group: string; sent: number }[]): Set<string> {
  const live = rows.filter((r) => r.group === 'live');
  const names = live.map((r) => r.name.trim().toLowerCase());
  return new Set(live.filter((r) => !r.sent && names.some((n) => n !== r.name.trim().toLowerCase() && n.startsWith(`${r.name.trim().toLowerCase()} - `))).map((r) => r.id));
}
