import { afterEach, beforeEach, describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { assertBuildStarts, swapInstall } from "../src/updater.js";

let root: string;
let app: string;
let staged: string;

function writeInstall(dir: string, label: string) {
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.mkdirSync(path.join(dir, "node_modules", "dep"), { recursive: true });
  fs.writeFileSync(path.join(dir, "dist", "index.js"), label);
  fs.writeFileSync(path.join(dir, "dist", `${label}-only.js`), label);
  fs.writeFileSync(path.join(dir, "node_modules", "dep", "index.js"), label);
  fs.writeFileSync(path.join(dir, "package.json"), label);
  fs.writeFileSync(path.join(dir, "package-lock.json"), label);
}

function expectInstall(label: string) {
  expect(fs.readdirSync(app).sort()).toEqual(["dist", "node_modules", "package-lock.json", "package.json"]);
  expect(fs.readdirSync(path.join(app, "dist")).sort()).toEqual(["index.js", `${label}-only.js`].sort());
  for (const file of ["dist/index.js", "node_modules/dep/index.js", "package.json", "package-lock.json"]) {
    expect(fs.readFileSync(path.join(app, file), "utf-8")).toBe(label);
  }
}

const ok = () => {};
const fail = (code: string) => { throw Object.assign(new Error(`${code}: simulated`), { code }); };

/** overlay2: a directory from an image layer cannot be renamed. */
const overlayRename = ((from: fs.PathLike, to: fs.PathLike) => {
  if (!/\.(next|prev)$/.test(String(from))) fail("EXDEV");
  fs.renameSync(from, to);
}) as typeof fs.renameSync;
const overlay = { existsSync: fs.existsSync, cpSync: fs.cpSync, rmSync: fs.rmSync, renameSync: overlayRename };

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "updater-"));
  app = path.join(root, "app");
  staged = path.join(root, "staged");
  writeInstall(app, "old");
  writeInstall(staged, "new");
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("swapInstall", () => {
  it("replaces the install without renaming image-layer directories", () => {
    swapInstall(app, staged, ok, overlay);
    expectInstall("new");
  });

  it("rolls back when verification fails", () => {
    expect(() => swapInstall(app, staged, () => { throw new Error("bad build"); }, overlay)).toThrow("bad build");
    expectInstall("old");
  });

  it("leaves the live install untouched when copying runs out of space", () => {
    for (const failAt of [1, 2, 3, 4, 5, 6, 7, 8]) {
      let calls = 0;
      const removed: string[] = [];
      const io = {
        ...overlay,
        cpSync: ((from, to, options) => { if (++calls === failAt) fail("ENOSPC"); fs.cpSync(from as string, to as string, options); }) as typeof fs.cpSync,
        rmSync: ((target, options) => { removed.push(String(target)); fs.rmSync(target, options); }) as typeof fs.rmSync,
      };
      expect(() => swapInstall(app, staged, ok, io)).toThrow("ENOSPC");
      expect(removed.every(target => /\.(next|prev)$/.test(target))).toBe(true);
      expectInstall("old");
    }
  });

  it("rolls back when any step of the swap fails", () => {
    for (const failAt of [1, 2, 3, 4]) {
      let calls = 0;
      const renameSync = ((from, to) => { if (++calls === failAt) fail("EIO"); overlayRename(from, to); }) as typeof fs.renameSync;
      expect(() => swapInstall(app, staged, ok, { ...overlay, renameSync })).toThrow("EIO");
      expectInstall("old");
    }
  });

  it("restores by copying when the backup cannot be renamed", () => {
    const renameSync = ((from, to) => { if (String(from).endsWith(".prev")) fail("EXDEV"); overlayRename(from, to); }) as typeof fs.renameSync;
    expect(() => swapInstall(app, staged, () => { throw new Error("bad build"); }, { ...overlay, renameSync })).toThrow("bad build");
    expectInstall("old");
  });

  it("keeps the backups and says so when the rollback itself fails", () => {
    const io = {
      ...overlay,
      renameSync: ((from, to) => { if (String(from).endsWith(".prev")) fail("EIO"); overlayRename(from, to); }) as typeof fs.renameSync,
      cpSync: ((from, to, options) => { if (String(from).endsWith(".prev")) fail("EIO"); fs.cpSync(from as string, to as string, options); }) as typeof fs.cpSync,
    };
    expect(() => swapInstall(app, staged, () => { throw new Error("bad build"); }, io)).toThrow(/rollback failed.*\.prev/);
    expect(fs.readFileSync(path.join(app, "dist.prev", "index.js"), "utf-8")).toBe("old");
  });

  it("ignores leftovers of an interrupted update", () => {
    fs.mkdirSync(path.join(app, "dist.prev"));
    fs.writeFileSync(path.join(app, "dist.prev", "junk.js"), "junk");
    fs.mkdirSync(path.join(app, "dist.next"));
    fs.writeFileSync(path.join(app, "dist.next", "junk.js"), "junk");
    swapInstall(app, staged, ok, overlay);
    expectInstall("new");
  });

  it.skipIf(process.platform === "win32")("keeps relative symlinks relative", () => {
    for (const dir of [app, staged]) {
      fs.mkdirSync(path.join(dir, "node_modules", ".bin"));
      fs.symlinkSync("../dep/index.js", path.join(dir, "node_modules", ".bin", "dep"));
    }
    swapInstall(app, staged, ok, overlay);
    expect(fs.readlinkSync(path.join(app, "node_modules", ".bin", "dep"))).toBe("../dep/index.js");
  });
});

describe("assertBuildStarts", () => {
  const server = (version: string) =>
    `require("http").createServer((q, s) => s.end(JSON.stringify({ version: "${version}" }))).listen(process.env.VAULT_API_PORT, "127.0.0.1")`;
  const entry = () => path.join(staged, "dist", "index.js");
  beforeEach(() => fs.writeFileSync(path.join(staged, "package.json"), "{}"));

  it("accepts a build that reports the expected version", async () => {
    fs.writeFileSync(entry(), server("9.9.9"));
    await assertBuildStarts(staged, "9.9.9", root, 15_000);
  }, 20_000);

  it("rejects a build that crashes on start and reports why", async () => {
    fs.writeFileSync(entry(), 'throw new Error("boom at startup")');
    await expect(assertBuildStarts(staged, "9.9.9", root, 15_000)).rejects.toThrow("boom at startup");
  }, 20_000);

  it("rejects a build that reports another version", async () => {
    fs.writeFileSync(entry(), server("1.0.0"));
    await expect(assertBuildStarts(staged, "9.9.9", root, 1_500)).rejects.toThrow("did not start");
  }, 20_000);
});
