// Independent experiment only. The caller already owns the OS lifetime exclusion.
// A logical receipt represents all the authorized rows; it is not a grant by itself.
export function boot(io, fresh) {
  const previous = io.get("active");
  const old = io.get("seal");
  // An unacknowledged boot may complete late, but cannot subsequently produce a matching seal.
  io.set("active",fresh);
  if (io.get("active") !== fresh) throw Error("ACTIVE_NOT_CONFIRMED");
  if (old !== null && !io.remove("seal")) throw Error("SEAL_NOT_CONSUMED");
  if (io.get("seal") !== null) throw Error("SEAL_NOT_CONSUMED");
  let record = null;
  if (old !== null && old.run === previous) {
    try { record=io.readFile(); } catch { /* Invalid application data is never authority. */ }
  }
  const restored = old !== null && record !== null && old.run === previous && old.run === record.run &&
    old.tag === record.tag ? record.project : null;
  let frozen = false;
  return {
    restored,
    stop(project) {
      if (frozen) throw Error("ALREADY_FROZEN");
      frozen = true;
      const entry = io.writeFile(fresh, project);
      io.set("seal", {run: fresh, tag: entry.tag});
    }
  };
}
