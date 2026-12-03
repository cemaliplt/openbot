import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { Schema } from "effect";
import { withoutElectronRuntimeFlags } from "./electron-spawn-env";
import { once, STATE_TIMEOUT_MS, until } from "./linux-above-apps-e2e";

const ROOT = resolve(import.meta.dirname, "..");
const OUT = join(ROOT, ".openbot-build", "linux-layer-overlay");
const GATE_BOUND_MS = 6_000;
const BOX = { x: 20, y: 10, width: 200, height: 60 };
const WINDOW = { x: 40, y: 30, width: 400, height: 200 };
const BUTTON = { x: 50, y: 30 };
const FIELD = { x: 170, y: 30 };
const SURFACE = "island-1";
const MESSAGE_ORDER = ["surface", "place", "region", "visible", "keyboard", "cursor"];
const OVERSIZE_LENGTH = 300_000;

const FAKE_QUICKSHELL = `const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.QS_FAKE_DIR;
const mode = fs.readFileSync(path.join(dir, "mode"), "utf8").trim();
const control = path.join(dir, "control.log");
fs.appendFileSync(path.join(dir, "starts.log"), process.pid + "\\n");
if (mode === "exit") process.exit(1);
if (mode === "silent") {
  setInterval(() => {}, 1000);
} else {
  const socket = net.connect(process.env.OPENBOT_LAYER_SOCKET);
  socket.on("error", () => {});
  let pending = "";
  const record = (line) => {
    const entry = { pid: process.pid, line };
    try {
      const message = JSON.parse(line);
      if (message.msg === "frame") {
        entry.copy = path.join(dir, "frames", process.pid + "-" + message.seq + ".bmp");
        fs.copyFileSync(message.path, entry.copy);
      }
    } catch {}
    fs.appendFileSync(path.join(dir, "received.log"), JSON.stringify(entry) + "\\n");
  };
  socket.on("data", (chunk) => {
    pending += chunk.toString("utf8");
    for (let index = pending.indexOf("\\n"); index !== -1; index = pending.indexOf("\\n")) {
      record(pending.slice(0, index));
      pending = pending.slice(index + 1);
    }
  });
  socket.on("connect", () => {
    let offset = fs.existsSync(control) ? fs.statSync(control).size : 0;
    if (mode === "bounce") setTimeout(() => process.exit(0), 150);
    setInterval(() => {
      if (!fs.existsSync(control)) return;
      const text = fs.readFileSync(control, "utf8");
      const fresh = text.slice(offset);
      offset = text.length;
      for (const line of fresh.split("\\n")) if (line) socket.write(JSON.parse(line).send);
    }, 50);
  });
}
`;

const decodeAnswer = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.Number, value: Schema.Unknown })),
);
const decodeDetect = Schema.decodeUnknownSync(
  Schema.Struct({ chosen: Schema.Boolean, kind: Schema.NullOr(Schema.String), support: Schema.NullOr(Schema.String) }),
);
const decodeStart = Schema.decodeUnknownSync(
  Schema.Struct({ overlay: Schema.Boolean, unavailable: Schema.Boolean, elapsedMs: Schema.Number }),
);
const decodeAttach = Schema.decodeUnknownSync(Schema.Struct({ attached: Schema.Boolean }));
const decodeClose = Schema.decodeUnknownSync(Schema.Struct({ unavailable: Schema.Boolean }));
const decodePage = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ clicks: Schema.Number, text: Schema.String, blurs: Schema.Number })),
);
const decodeText = Schema.decodeUnknownSync(Schema.String);
const decodeRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ pid: Schema.Number, line: Schema.String, copy: Schema.optional(Schema.String) }),
  ),
);
const decodeMessage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      msg: Schema.String,
      id: Schema.optional(Schema.String),
      rects: Schema.optional(Schema.Array(Schema.Struct({ x: Schema.Number, y: Schema.Number }))),
      path: Schema.optional(Schema.String),
      seq: Schema.optional(Schema.Number),
      x: Schema.optional(Schema.Number),
      y: Schema.optional(Schema.Number),
      width: Schema.optional(Schema.Number),
      height: Schema.optional(Schema.Number),
      imageWidth: Schema.optional(Schema.Number),
      imageHeight: Schema.optional(Schema.Number),
    }),
  ),
);
type Message = typeof decodeMessage extends (input: string) => infer A ? A : never;

interface Received {
  pid: number;
  message: Message;
  copy: string | undefined;
}

interface Session {
  name: string;
  child: ChildProcess;
  fakeDirectory: string;
  logLines: string[];
  runtime: string;
  send: <A>(command: Record<string, string | number | boolean>, decode: (value: unknown) => A) => Promise<A>;
}

function electronPath(): string {
  return join(
    ROOT,
    "node_modules",
    "electron",
    "dist",
    readFileSync(join(ROOT, "node_modules", "electron", "path.txt"), "utf8").trim(),
  );
}

function buildHarness(): string {
  const bundle = join(OUT, "harness.cjs");
  const build = spawnSync(process.execPath, [
    "build",
    join(ROOT, "scripts", "linux-layer-overlay-harness.ts"),
    "--target=node",
    "--format=cjs",
    "--external=electron",
    `--outfile=${bundle}`,
  ]);
  assert.equal(build.status, 0, `bun build failed: ${build.stderr.toString()}`);
  return bundle;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function fakePids(directory: string): number[] {
  const file = join(directory, "starts.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map(Number);
}

function readReceived(directory: string): Received[] {
  const file = join(directory, "received.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const record = decodeRecord(line);
      return { pid: record.pid, message: decodeMessage(record.line), copy: record.copy };
    });
}

function receivedFrom(session: Session, pid: number): Received[] {
  return readReceived(session.fakeDirectory).filter((entry) => entry.pid === pid);
}

function sendFromFake(session: Session, line: string): void {
  appendFileSync(join(session.fakeDirectory, "control.log"), `${JSON.stringify({ send: `${line}\n` })}\n`);
}

function pointer(type: string, at: { x: number; y: number }, button: string, clicks: number): string {
  return JSON.stringify({
    msg: "pointer",
    id: SURFACE,
    type,
    x: at.x,
    y: at.y,
    globalX: at.x + WINDOW.x,
    globalY: at.y + WINDOW.y,
    button,
    clicks,
    deltaX: 0,
    deltaY: 0,
    modifiers: [],
  });
}

function click(session: Session, at: { x: number; y: number }): void {
  sendFromFake(session, pointer("move", at, "none", 0));
  sendFromFake(session, pointer("down", at, "left", 1));
  sendFromFake(session, pointer("up", at, "left", 1));
}

async function startSession(
  bundle: string,
  root: string,
  name: string,
  mode: string,
  extra: NodeJS.ProcessEnv = {},
): Promise<Session> {
  const fakeDirectory = join(root, `fake-${name}`);
  await mkdir(join(fakeDirectory, "frames"), { recursive: true });
  await writeFile(join(fakeDirectory, "mode"), mode);
  const runtime = join(root, `runtime-${name}`);
  await mkdir(runtime, { recursive: true, mode: 0o700 });
  const environment: NodeJS.ProcessEnv = {
    ...withoutElectronRuntimeFlags(process.env),
    ...extra,
    PATH: join(root, "bin"),
    XDG_RUNTIME_DIR: runtime,
    QS_FAKE_DIR: fakeDirectory,
    OPENBOT_LOG_LEVEL: "debug",
    OPENBOT_E2E_RESOURCES: join(ROOT, "resources", "linux-layer-overlay"),
    HYPRLAND_INSTANCE_SIGNATURE: "e2e_layer",
  };
  delete environment.WAYLAND_DISPLAY;
  delete environment.DISPLAY;
  delete environment.ELECTRON_OZONE_PLATFORM_HINT;
  delete environment.OPENBOT_LAYER_OVERLAY;
  const child = spawn(
    electronPath(),
    [
      bundle,
      `--user-data-dir=${join(root, `user-data-${name}`)}`,
      "--no-sandbox",
      "--ozone-platform=headless",
      "--ozone-override-screen-size=1600,1000",
    ],
    { env: environment, stdio: ["pipe", "pipe", "pipe"] },
  );
  const logLines: string[] = [];
  child.stderr?.on("data", (chunk: Buffer) => logLines.push(...chunk.toString("utf8").split("\n")));
  const waiting = new Map<number, (value: unknown) => void>();
  let ready: () => void = () => undefined;
  const readyPromise = new Promise<void>((done) => {
    ready = done;
  });
  assert.ok(child.stdout, "the harness has a stdout pipe");
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line === "@@ready") return ready();
    if (!line.startsWith("@@")) {
      logLines.push(line);
      return;
    }
    const answer = decodeAnswer(line.slice(2));
    waiting.get(answer.id)?.(answer.value);
    waiting.delete(answer.id);
  });
  let next = 0;
  const send: Session["send"] = (command, decode) =>
    new Promise((done, fail) => {
      next += 1;
      const id = next;
      const timer = setTimeout(() => fail(new Error(`No answer to ${command.op}.`)), STATE_TIMEOUT_MS);
      waiting.set(id, (value) => {
        clearTimeout(timer);
        try {
          done(decode(value));
        } catch (cause) {
          fail(cause instanceof Error ? cause : new Error(String(cause)));
        }
      });
      child.stdin?.write(`${JSON.stringify({ ...command, id })}\n`);
    });
  await Promise.race([
    readyPromise,
    once(child).then((code) => {
      throw new Error(`the harness stopped before it was ready (${code}): ${logLines.join("\n")}`);
    }),
  ]);
  return { name, child, fakeDirectory, logLines, runtime, send };
}

async function finishSession(session: Session): Promise<void> {
  await session.send({ op: "quit" }, () => undefined);
  assert.equal(await once(session.child), 0, `the ${session.name} harness exits cleanly`);
}

function checkBmp(file: string, frame: Message): void {
  const bytes = readFileSync(file);
  assert.equal(bytes.toString("latin1", 0, 2), "BM", "the frame is a BMP");
  assert.equal(bytes.readUInt32LE(2), bytes.length, "the BMP file size field matches the file");
  assert.equal(bytes.readUInt32LE(14), 124, "the BMP has a BITMAPV5 header");
  assert.equal(bytes.readUInt16LE(28), 32, "the BMP has 32 bits per pixel");
  const width = bytes.readInt32LE(18);
  const height = -bytes.readInt32LE(22);
  assert.deepEqual([width, height], [BOX.width, BOX.height], "the BMP size equals the crop box");
  assert.equal(bytes.length, 14 + 124 + width * height * 4, "the BMP holds exactly the cropped pixels");
  const pixelOffset = bytes.readUInt32LE(10);
  assert.deepEqual(
    [...bytes.subarray(pixelOffset, pixelOffset + 4)],
    [0x33, 0x33, 0xcc, 0xff],
    "the first pixel of the crop is the button colour of the page",
  );
  assert.deepEqual(
    [frame.x, frame.y, frame.width, frame.height],
    [BOX.x, BOX.y, BOX.width, BOX.height],
    "the crop box matches the opaque part of the test page",
  );
  assert.deepEqual(
    [frame.imageWidth, frame.imageHeight],
    [WINDOW.width, WINDOW.height],
    "the frame message names the full image size",
  );
}

async function detectScenario(session: Session, binDirectory: string, emptyDirectory: string, plainDirectory: string) {
  const detect = (signature: boolean, ozone: string, optOut: boolean, path: string) =>
    session.send({ op: "detect", signature, ozone, optOut, path }, decodeDetect);
  const layer = await detect(true, "wayland", false, binDirectory);
  assert.deepEqual(
    layer,
    { chosen: true, kind: "layer", support: "layer" },
    "Hyprland, Wayland and Quickshell choose layer",
  );
  const noSignature = await detect(false, "wayland", false, binDirectory);
  assert.deepEqual(
    [noSignature.chosen, noSignature.kind],
    [false, null],
    "without a Hyprland signature the kind stays what it was",
  );
  const onX11 = await detect(true, "x11", false, binDirectory);
  assert.deepEqual([onX11.chosen, onX11.kind], [false, "x11"], "off native Wayland the kind stays x11");
  const optedOut = await detect(true, "wayland", true, binDirectory);
  assert.deepEqual(
    [optedOut.chosen, optedOut.kind, optedOut.support],
    [false, null, "unsupported"],
    "OPENBOT_LAYER_OVERLAY=0 keeps the old kind",
  );
  const missing = await detect(true, "wayland", false, emptyDirectory);
  assert.deepEqual([missing.chosen, missing.kind], [false, null], "a missing quickshell keeps the old kind");
  const notExecutable = await detect(true, "wayland", false, plainDirectory);
  assert.deepEqual(
    [notExecutable.chosen, notExecutable.kind],
    [false, null],
    "a quickshell that cannot run is ignored",
  );
  return { layer, noSignature, onX11, optedOut, missing, notExecutable };
}

async function gateScenario(
  bundle: string,
  root: string,
  name: string,
  mode: string,
  executable: string,
  binDirectory: string,
) {
  const session = await startSession(bundle, root, name, mode);
  const result = await session.send({ op: "start", executable }, decodeStart);
  assert.equal(result.overlay, false, `${name}: no overlay is returned`);
  assert.equal(result.unavailable, true, `${name}: layerOverlayUnavailable() is true`);
  assert.ok(result.elapsedMs < GATE_BOUND_MS, `${name}: the gate answers within the bound (${result.elapsedMs} ms)`);
  const again = await session.send(
    { op: "detect", signature: true, ozone: "wayland", optOut: false, path: binDirectory },
    decodeDetect,
  );
  assert.equal(again.chosen, false, `${name}: a failed start turns the layer choice off`);
  await finishSession(session);
  return result;
}

async function main(): Promise<void> {
  if (process.platform !== "linux") {
    process.stdout.write("SKIP: Linux only\n");
    return;
  }
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });
  const root = await mkdtemp(join(tmpdir(), "openbot-layer-e2e-"));
  const sessions: Session[] = [];
  try {
    const bin = join(root, "bin");
    const empty = join(root, "empty");
    const plain = join(root, "plain");
    for (const directory of [bin, empty, plain]) await mkdir(directory, { recursive: true });
    const fake = join(bin, "quickshell");
    await writeFile(fake, `#!${process.execPath}\n${FAKE_QUICKSHELL}`);
    await chmod(fake, 0o755);
    await writeFile(join(plain, "quickshell"), "");
    await chmod(join(plain, "quickshell"), 0o644);
    const bundle = buildHarness();
    const missingExecutable = join(root, "nowhere", "quickshell");

    const deadPid = spawnSync("true").pid;
    assert.ok(deadPid, "a finished process gives a dead pid");
    const staleName = `openbot-layer-${deadPid}`;
    const liveName = `openbot-layer-${process.pid}`;

    const main = await startSession(bundle, root, "main", "ok");
    sessions.push(main);
    for (const name of [staleName, liveName]) {
      await mkdir(join(main.runtime, name), { recursive: true });
      await writeFile(join(main.runtime, name, "frame.bmp"), "old");
    }
    const detection = await detectScenario(main, bin, empty, plain);

    const started = await main.send({ op: "start", executable: fake }, decodeStart);
    assert.equal(started.overlay, true, "a fake quickshell that connects gives an overlay");
    assert.equal(started.unavailable, false, "the overlay is available");
    assert.ok(started.elapsedMs < GATE_BOUND_MS, "the overlay starts within the bound");
    assert.equal(
      existsSync(join(main.runtime, staleName)),
      false,
      "a stale directory of a dead pid is removed at start",
    );
    assert.equal(existsSync(join(main.runtime, liveName)), true, "the directory of a running process is kept");
    const ownDirectory = join(main.runtime, `openbot-layer-${main.child.pid}`);
    assert.equal(existsSync(join(ownDirectory, "control.sock")), true, "the control socket exists");

    const attached = await main.send({ op: "attach", kind: "island" }, decodeAttach);
    assert.equal(attached.attached, true, "the window attaches to the overlay");
    const [firstPid] = await until(() => {
      const pids = fakePids(main.fakeDirectory);
      return pids.length > 0 && pids;
    }, "the fake quickshell start");
    assert.ok(firstPid, "the fake quickshell has a pid");
    const frameEntry = await until(
      () => receivedFrom(main, firstPid).find((entry) => entry.message.msg === "frame"),
      "a frame message",
    );
    const names = receivedFrom(main, firstPid).map((entry) => entry.message.msg);
    assert.deepEqual(names.slice(0, MESSAGE_ORDER.length), MESSAGE_ORDER, "the state arrives in protocol order");
    assert.ok(names.includes("frame"), "a frame message arrives");
    assert.ok(frameEntry.copy, "the fake copied the frame file");
    checkBmp(frameEntry.copy, frameEntry.message);
    assert.equal(existsSync(frameEntry.message.path ?? ""), true, "the frame file stays in the overlay directory");
    assert.ok((frameEntry.message.path ?? "").startsWith(ownDirectory), "the frame lives in the overlay directory");

    await main.send({ op: "region" }, () => undefined);
    await until(
      () => receivedFrom(main, firstPid).filter((entry) => entry.message.msg === "region").length >= 2,
      "the region message",
    );
    const region = receivedFrom(main, firstPid)
      .filter((entry) => entry.message.msg === "region")
      .at(-1);
    assert.deepEqual(region?.message.rects?.[0], { x: BOX.x, y: BOX.y }, "the region carries the rectangle");

    click(main, BUTTON);
    await until(
      async () => (await main.send({ op: "page" }, decodeText).then(decodePage)).clicks === 1,
      "the page click",
    );
    click(main, FIELD);
    sendFromFake(main, JSON.stringify({ msg: "key", id: SURFACE, type: "char", key: "", text: "ğ", modifiers: [] }));
    await until(
      async () => (await main.send({ op: "page" }, decodeText).then(decodePage)).text === "ğ",
      "the typed text",
    );
    const blursBefore = decodePage(await main.send({ op: "page" }, decodeText)).blurs;
    sendFromFake(main, JSON.stringify({ msg: "blur", id: SURFACE }));
    await until(
      async () => (await main.send({ op: "page" }, decodeText).then(decodePage)).blurs > blursBefore,
      "the page blur",
    );

    for (const line of [
      "this is not json",
      '{"msg":"pointer"}',
      '{"msg":"nothing","id":"island-1"}',
      pointer("down", { x: 1, y: 1 }, "left", 1).replace("island-1", "x".repeat(OVERSIZE_LENGTH)),
      JSON.stringify({ msg: "pointer", id: "missing-surface" }),
    ]) {
      sendFromFake(main, line);
    }
    click(main, BUTTON);
    await until(
      async () => (await main.send({ op: "page" }, decodeText).then(decodePage)).clicks === 2,
      "the click after bad lines",
    );
    await until(
      () =>
        main.logLines.some((line) => line.includes("did not decode")) &&
        main.logLines.some((line) => line.includes("too long")),
      "both drops in the log",
    );
    assert.equal(main.child.exitCode, null, "bad lines do not stop the app");
    assert.equal(alive(firstPid), true, "bad lines do not stop the fake");

    process.kill(firstPid, "SIGKILL");
    const secondPid = await until(() => fakePids(main.fakeDirectory)[1], "the respawned quickshell");
    const resent = await until(() => {
      const entries = receivedFrom(main, secondPid);
      return entries.some((entry) => entry.message.msg === "frame") && entries;
    }, "the state resent to the respawned quickshell");
    assert.deepEqual(
      resent.map((entry) => entry.message.msg).slice(0, MESSAGE_ORDER.length),
      MESSAGE_ORDER,
      "the full state is resent in order",
    );
    const resentRegion = resent.find((entry) => entry.message.msg === "region");
    assert.deepEqual(resentRegion?.message.rects?.[0], { x: BOX.x, y: BOX.y }, "the region is resent");
    assert.ok(
      resent.some((entry) => entry.message.msg === "frame"),
      "the last frame is resent",
    );

    const closed = await main.send({ op: "close" }, decodeClose);
    assert.equal(closed.unavailable, false, "closing the scope is not a failure");
    await until(() => !existsSync(ownDirectory), "the overlay directory to go");
    assert.equal(existsSync(join(ownDirectory, "control.sock")), false, "the socket is removed");
    await until(() => !alive(secondPid), "the quickshell child to stop");
    await finishSession(main);
    sessions.pop();

    const gates = {
      connects: started,
      missing: await gateScenario(bundle, root, "gate-missing", "ok", missingExecutable, bin),
      exits: await gateScenario(bundle, root, "gate-exit", "exit", fake, bin),
      silent: await gateScenario(bundle, root, "gate-silent", "silent", fake, bin),
    };
    for (const name of ["gate-exit", "gate-silent"]) {
      await sleep(100);
      for (const pid of fakePids(join(root, `fake-${name}`))) {
        await until(() => !alive(pid), `the fake of ${name} to stop`);
      }
    }

    const bounce = await startSession(bundle, root, "bounce", "bounce");
    sessions.push(bounce);
    const bounced = await bounce.send({ op: "start", executable: fake }, decodeStart);
    assert.equal(bounced.overlay, true, "the first connection returns the overlay");
    const allStarts = await until(() => {
      const pids = fakePids(bounce.fakeDirectory);
      return pids.length >= 4 && pids;
    }, "three respawns");
    await until(
      () => bounce.logLines.filter((line) => line.includes("stopped too often")).length === 1,
      "the give-up line",
    );
    await sleep(2_000);
    assert.equal(fakePids(bounce.fakeDirectory).length, 4, "no respawn happens after the give-up");
    assert.equal(
      bounce.logLines.filter((line) => line.includes("stopped too often")).length,
      1,
      "the give-up is logged once",
    );
    const bounceClosed = await bounce.send({ op: "close" }, decodeClose);
    assert.equal(bounceClosed.unavailable, true, "layerOverlayUnavailable() is true after the give-up");
    await finishSession(bounce);
    sessions.pop();

    const report = { detection, gates, respawns: allStarts.length - 1, passed: true };
    await writeFile(join(OUT, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
    process.stdout.write(`PASS: ${join(OUT, "report.json")}\n`);
  } finally {
    for (const session of sessions) {
      if (session.child.exitCode === null && session.child.signalCode === null) {
        session.child.kill("SIGTERM");
        await once(session.child);
      }
    }
    for (const name of ["main", "gate-missing", "gate-exit", "gate-silent", "bounce"]) {
      for (const pid of fakePids(join(root, `fake-${name}`))) if (alive(pid)) process.kill(pid, "SIGTERM");
    }
    await rm(root, { recursive: true, force: true });
  }
}

await main();
