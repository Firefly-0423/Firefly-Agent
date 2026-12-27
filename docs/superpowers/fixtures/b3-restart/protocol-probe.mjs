// Synthetic reference for the previously proposed *single seal* protocol.
// This is not Firefly production code and never calls a credential API.
export function boot(io, fresh) {
  const old = io.get("seal");
  const record = io.readFile();
  if (old !== null) io.remove("seal");
  if (io.get("seal") !== null) throw Error("SEAL_NOT_CONSUMED");
  const restored = old !== null && record !== null && old.run === record.run &&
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
