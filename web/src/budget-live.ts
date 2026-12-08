// Live refresh (R2.8): while the Budget screen is open, ask for the change counter every 20 seconds
// and tell the screen when it moved, so one grown-up's change shows on the other's screen without a
// reload. The caller stops it when the screen closes or locks. Quiet on errors: the next try goes on.

export const REV_POLL_MS = 20 * 1000

/** Starts polling `fetchRev`. The first answer is only remembered; `onChange` runs when a later one differs. Returns stop(). */
export function watchRev(fetchRev: () => Promise<{ rev: number }>, onChange: () => void, intervalMs = REV_POLL_MS): () => void {
  let last: number | null = null
  let stopped = false
  let busy = false
  const check = async () => {
    if (busy || stopped) return
    busy = true
    try {
      const { rev } = await fetchRev()
      if (stopped) return
      const moved = last !== null && rev !== last
      last = rev
      if (moved) onChange()
    } catch { /* offline or locked: the screen handles that elsewhere; try again next time */ } finally { busy = false }
  }
  void check()
  const id = setInterval(check, intervalMs)
  return () => { stopped = true; clearInterval(id) }
}
