// lib/conductor/lane-key.js
//
// A lane outlives its sessions: a handoff starts "<name> 2" (or bumps the build number),
// so state that belongs to the lane (the ship lock, a merge-train entry) is keyed by the
// session name without its trailing number (BOB-201, RF-3682: three handoffs left the API
// lock under a finished session).
//
//   "rf-3538 templates lane A 5" -> "rf-3538 templates lane A"
//   "Conductor 89"               -> "Conductor"
//   "lane b"                     -> "lane b"
//
// A session with no name has no lane: null, and nothing is matched by lane for it.

export function laneKey(name) {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (!trimmed) return null;
  const key = trimmed.replace(/\s+\d+$/, '').trim();
  return key || null;
}

/** True when both names are set and belong to the same lane. */
export function sameLane(a, b) {
  const ka = laneKey(a);
  return ka !== null && ka === laneKey(b);
}
