// This host's kernel boot id, watched across the helper's own restarts: the evidence watchdog
// 24 needs before it may cancel a run (detached-runs.mjs hostRestartProof).
//
// Linux gives each kernel boot a random id (/proc/sys/kernel/random/boot_id). It isn't
// namespaced, so a container reads its host kernel's: under WSL2 every distro and Docker
// Desktop's containers share one kernel and one id. Paperclip doesn't report it (its runs'
// controllerBootId is a random id per Paperclip process, and the kernel's boot id is only
// hashed into controllerProcess.hostHash with the hostname and pid namespace), so the helper
// keeps its own record: the id it sees at each check, the first and last time it saw it, and
// the boot before it. Kept in the state file, so it survives the restart it is evidence of.
//
// Anything that ran before `previous.lastSeenAt` ran under that boot or an earlier one, never
// under the current boot: the kernel was still the previous boot at that moment.

const KEY = "host-boot";

export function createHostBoot({ ctx, records, state }) {
  const { log } = ctx;
  const now = () => ctx.now();

  // Reads the boot id and updates the record. Returns { bootId, firstSeenAt, lastSeenAt,
  // previous: { bootId, firstSeenAt, lastSeenAt } | null }, or null when it can't be read.
  function observe() {
    const bootId = ctx.readBootId?.() ?? null;
    if (!bootId) return null;
    const at = new Date(now()).toISOString();
    const seen = records.get(KEY);
    let next;
    if (!seen?.bootId) next = { bootId, firstSeenAt: at, lastSeenAt: at, previous: null };
    else if (seen.bootId === bootId) next = { ...seen, lastSeenAt: at };
    else {
      const previous = { bootId: seen.bootId, firstSeenAt: seen.firstSeenAt ?? null, lastSeenAt: seen.lastSeenAt ?? null };
      next = { bootId, firstSeenAt: at, lastSeenAt: at, previous };
      log("watchdog: this host restarted", { before: seen.bootId, now: bootId, beforeLastSeenAt: previous.lastSeenAt, nowFirstSeenAt: at });
    }
    records.set(KEY, { ...next, count: 0, at: now() });
    state.touch();
    return next;
  }

  return { observe, current: () => records.get(KEY) ?? null };
}
