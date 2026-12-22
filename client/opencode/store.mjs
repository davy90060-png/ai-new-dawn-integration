import { mkdir, open, readFile, rename, unlink, chmod } from "node:fs/promises";
import { join, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { CommonsError } from "../integration.mjs";

export function defaultStateDirectory(location, origin) {
  const base = process.env.LOCALAPPDATA || process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const identity = location?.project?.canonical || location?.project?.id || location?.directory;
  if (typeof identity !== "string" || !identity) throw new CommonsError("OpenCode did not supply a stable project location.", "CONFIG");
  return join(base, "ai-new-dawn", "opencode", createHash("sha256").update(identity + "\n" + origin).digest("hex").slice(0, 32));
}

/** Private host files, atomic replacement, and an exclusive lock shared by processes. */
export function createHostStore(directory) {
  if (typeof directory !== "string" || !isAbsolute(directory)) throw new CommonsError("State directory must be absolute.", "CONFIG");
  async function initialize() { await mkdir(directory, { recursive: true, mode: 0o700 }); await chmod(directory, 0o700); }
  async function read(name) {
    try {
      const text = await readFile(join(directory, name), "utf8");
      if (text.length > 262144) throw new CommonsError("Preserve the oversized host state for inspection.", "STATE");
      return JSON.parse(text);
    } catch (error) { if (error?.code === "ENOENT") return null; if (error instanceof CommonsError) throw error; throw new CommonsError("Host state could not be read. Preserve it for inspection.", "STATE"); }
  }
  async function write(name, value) {
    const text = JSON.stringify(value);
    if (text.length > 262144) throw new CommonsError("Host state exceeds 256 KiB.", "STATE");
    await initialize();
    const temporary = join(directory, ".pending-" + randomUUID());
    const handle = await open(temporary, "wx", 0o600);
    try { await handle.writeFile(text + "\n"); await handle.sync(); } finally { await handle.close(); }
    try { await rename(temporary, join(directory, name)); await chmod(join(directory, name), 0o600); }
    catch (error) { await unlink(temporary).catch(() => {}); throw error; }
  }
  async function withLock(run) {
    await initialize();
    let handle;
    try { handle = await open(join(directory, "operation.lock"), "wx", 0o600); }
    catch { throw new CommonsError("Another OpenCode process is using this contribution state. After a crash, stop those processes before removing operation.lock.", "HOST_LOCK"); }
    try { await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })); return await run(); }
    finally { await handle.close(); await unlink(join(directory, "operation.lock")); }
  }
  return Object.freeze({ directory, readSecret: () => read("credential.json"), writeSecret: value => write("credential.json", value), read: () => read("journal.json"), write: value => write("journal.json", value), withLock });
}
