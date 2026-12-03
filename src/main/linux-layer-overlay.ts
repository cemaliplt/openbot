import { type ChildProcess, spawn } from "node:child_process";
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createOpenBotLogger, toLogValue } from "@openbot/logging";
import { Effect, Option, Schema } from "effect";
import {
  app,
  type BrowserWindow,
  type KeyboardInputEvent,
  type MouseInputEvent,
  type MouseWheelInputEvent,
  type Point,
  type Rectangle,
  screen,
} from "electron";
import { hyprlandCursorPosition } from "./linux-hyprland-overlay";
import type { LayerDisplays } from "./linux-layer-displays";

const logger = createOpenBotLogger("linux-layer-overlay");

const MAX_FPS = 90;
const PASSIVE_FPS = 30;
const UNKNOWN_REFRESH_RATE = 60;
const CALM_DELAY_MS = 1_000;
const MAX_LINE_LENGTH = 256 * 1024;
const FRAME_NAME_COUNT = 3;
const RESTART_WINDOW_MS = 60_000;
const MAX_RESTARTS = 3;
const RESTART_DELAY_MS = 500;
const KILL_DELAY_MS = 1_500;
const FAILURE_RETRY_MS = 24 * 60 * 60 * 1_000;
const BMP_HEADER_SIZE = 124;
const BMP_FILE_HEADER_SIZE = 14;
const BYTES_PER_PIXEL = 4;
const ALPHA_SHIFT = 24;
const CROP_AREA_DIVISOR = 2;
const FIRST_CONNECTION_TIMEOUT = "2 seconds";
const ENVIRONMENT_NAMES = new Set([
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "LANG",
  "LANGUAGE",
  "WAYLAND_DISPLAY",
  "DISPLAY",
  "HYPRLAND_INSTANCE_SIGNATURE",
  "DBUS_SESSION_BUS_ADDRESS",
  "LD_LIBRARY_PATH",
  "QML2_IMPORT_PATH",
]);
const ENVIRONMENT_PREFIXES = ["LC_", "XDG_", "QT_", "XCURSOR_", "QS_", "FONTCONFIG_"];
const APPIMAGE_VARIABLES = [
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "QT_PLUGIN_PATH",
  "QML2_IMPORT_PATH",
  "QT_QPA_PLATFORM",
  "APPDIR",
  "APPIMAGE",
  "OWD",
  "ARGV0",
];

const FAILURE_FILE = "layer-overlay-failure.json";

const FailureRecord = Schema.Struct({
  executable: Schema.String,
  mtimeMs: Schema.Finite,
  size: Schema.Finite,
  recordedAt: Schema.Finite,
});
const decodeFailure = Schema.decodeUnknownOption(Schema.fromJsonString(FailureRecord));
const encodeFailure = Schema.encodeSync(Schema.fromJsonString(FailureRecord));

let overlayUnavailable = false;

function failureFile(): string {
  return join(app.getPath("userData"), FAILURE_FILE);
}

function executableStamp(executable: string): { mtimeMs: number; size: number } | null {
  try {
    const { mtimeMs, size } = statSync(executable);
    return { mtimeMs, size };
  } catch {
    return null;
  }
}

function readFailureFile(file: string): string | null {
  try {
    return readFileSync(file, "utf8");
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ENOENT" ? null : "";
  }
}

function readRecordedFailure(executable: string): boolean {
  const file = failureFile();
  const text = readFailureFile(file);
  if (text === null) return false;
  const record = decodeFailure(text);
  const stamp = executableStamp(executable);
  if (
    Option.isSome(record) &&
    stamp &&
    record.value.executable === executable &&
    record.value.mtimeMs === stamp.mtimeMs &&
    record.value.size === stamp.size &&
    Date.now() - record.value.recordedAt < FAILURE_RETRY_MS
  )
    return true;
  logger.info(
    "The recorded Quickshell failure is old, unreadable or for another Quickshell. Trying the overlay again.",
  );
  try {
    rmSync(file, { force: true });
  } catch (error) {
    logger.warn("Could not remove the recorded Quickshell failure:", toLogValue(error));
  }
  return false;
}

const recordedFailures = new Map<string, boolean>();

export function layerOverlayFailureRecorded(executable: string): boolean {
  const known = recordedFailures.get(executable);
  if (known !== undefined) return known;
  const recorded = readRecordedFailure(executable);
  recordedFailures.set(executable, recorded);
  return recorded;
}

function recordFailure(executable: string): void {
  const stamp = executableStamp(executable);
  if (!stamp) {
    logger.warn("The Quickshell failure was not recorded because the executable cannot be read.");
    return;
  }
  const file = failureFile();
  const temporaryFile = `${file}.tmp`;
  try {
    writeFileSync(temporaryFile, encodeFailure({ executable, ...stamp, recordedAt: Date.now() }));
    renameSync(temporaryFile, file);
    logger.warn(`Quickshell failed. The layer overlay stays off for a day or until Quickshell changes (${file}).`);
  } catch (error) {
    logger.warn("Could not record the Quickshell failure:", toLogValue(error));
  }
}

export function layerOverlayUnavailable(): boolean {
  return overlayUnavailable;
}

export type LayerSurfaceKind = "island" | "dock";

export interface LayerOverlay {
  attach(window: BrowserWindow, kind: LayerSurfaceKind): void;
  detach(window: BrowserWindow): void;
  setInputRegion(window: BrowserWindow, rects: readonly Rectangle[]): void;
  setVisible(window: BrowserWindow, visible: boolean): void;
  setKeyboardFocus(window: BrowserWindow, focused: boolean): void;
  setInteractive(window: BrowserWindow, interactive: boolean): void;
  cursorScreenPoint(): Point;
}

const SurfaceId = Schema.String.check(Schema.isMaxLength(64));

const Modifiers = Schema.Array(Schema.Literals(["shift", "control", "alt", "meta"])).check(Schema.isMaxLength(8));

const PointerMessage = Schema.Struct({
  msg: Schema.Literal("pointer"),
  id: SurfaceId,
  type: Schema.Literals(["enter", "move", "leave", "down", "up", "wheel"]),
  x: Schema.Finite,
  y: Schema.Finite,
  globalX: Schema.Finite,
  globalY: Schema.Finite,
  button: Schema.Literals(["none", "left", "middle", "right"]),
  clicks: Schema.Finite,
  deltaX: Schema.Finite,
  deltaY: Schema.Finite,
  modifiers: Modifiers,
});
type PointerMessage = typeof PointerMessage.Type;

const KeyMessage = Schema.Struct({
  msg: Schema.Literal("key"),
  id: SurfaceId,
  type: Schema.Literals(["down", "up", "char"]),
  key: Schema.String.check(Schema.isMaxLength(32)),
  text: Schema.String.check(Schema.isMaxLength(16)),
  modifiers: Modifiers,
});
type KeyMessage = typeof KeyMessage.Type;

const BlurMessage = Schema.Struct({
  msg: Schema.Literal("blur"),
  id: SurfaceId,
});

const decodeIncoming = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([PointerMessage, KeyMessage, BlurMessage])),
);

interface FrameMessage {
  msg: "frame";
  id: string;
  path: string;
  seq: number;
  x: number;
  y: number;
  width: number;
  height: number;
  imageWidth: number;
  imageHeight: number;
}

type OutgoingMessage =
  | { msg: "surface"; id: string; kind: LayerSurfaceKind }
  | {
      msg: "place";
      id: string;
      display: Rectangle;
      x: number;
      y: number;
      width: number;
      height: number;
    }
  | FrameMessage
  | { msg: "region"; id: string; rects: Rectangle[] }
  | { msg: "visible"; id: string; visible: boolean }
  | { msg: "keyboard"; id: string; focused: boolean }
  | { msg: "cursor"; id: string; shape: string }
  | { msg: "remove"; id: string };

interface Surface {
  id: string;
  kind: LayerSurfaceKind;
  window: BrowserWindow;
  bounds: Rectangle;
  region: Rectangle[];
  visible: boolean;
  keyboard: boolean;
  forced: boolean;
  pointerInside: boolean;
  interactive: boolean;
  calmTimer: ReturnType<typeof setTimeout> | null;
  appliedRate: number;
  refreshRate: number;
  cursor: string;
  frame: FrameMessage | null;
  frameCount: number;
  visibleBox: PixelBox | null;
  visibleSize: Point | null;
  buttons: Set<string>;
  dispose: () => void;
}

export function quickshellExecutable(environment: NodeJS.ProcessEnv): string | null {
  for (const directory of (environment.PATH ?? "").split(delimiter)) {
    if (!directory) continue;
    const candidate = join(directory, "quickshell");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

export function layerOverlayResourceDirectory(resourcesPath: string, packaged: boolean, appPath: string): string {
  return packaged ? join(resourcesPath, "linux-layer-overlay") : join(appPath, "resources", "linux-layer-overlay");
}

function interactiveRate(refreshRate: number): number {
  const rounded = Math.round(refreshRate);
  return Math.min(MAX_FPS, rounded > 0 ? rounded : UNKNOWN_REFRESH_RATE);
}

function passiveRate(refreshRate: number): number {
  return Math.min(PASSIVE_FPS, interactiveRate(refreshRate));
}

interface PixelBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function pixelWords(bitmap: Buffer): Uint32Array {
  if (bitmap.byteOffset % BYTES_PER_PIXEL === 0) {
    return new Uint32Array(bitmap.buffer, bitmap.byteOffset, bitmap.length / BYTES_PER_PIXEL);
  }
  return new Uint32Array(bitmap.buffer.slice(bitmap.byteOffset, bitmap.byteOffset + bitmap.length));
}

function visibleBox(pixels: Uint32Array, width: number, height: number): PixelBox | null {
  let left = width;
  let right = -1;
  let top = -1;
  let bottom = -1;
  for (let y = 0; y < height; y++) {
    const row = y * width;
    let first = -1;
    let last = -1;
    for (let x = 0; x < width; x++) {
      if ((pixels[row + x] ?? 0) >>> ALPHA_SHIFT === 0) continue;
      if (first === -1) first = x;
      last = x;
    }
    if (first === -1) continue;
    if (top === -1) top = y;
    bottom = y;
    if (first < left) left = first;
    if (last > right) right = last;
  }
  if (top === -1) return null;
  return { x: left, y: top, width: right - left + 1, height: bottom - top + 1 };
}

function rowOccupied(pixels: Uint32Array, imageWidth: number, y: number, box: PixelBox): boolean {
  const row = y * imageWidth;
  for (let x = box.x; x < box.x + box.width; x++) {
    if ((pixels[row + x] ?? 0) >>> ALPHA_SHIFT !== 0) return true;
  }
  return false;
}

function columnOccupied(pixels: Uint32Array, imageWidth: number, x: number, box: PixelBox): boolean {
  for (let y = box.y; y < box.y + box.height; y++) {
    if ((pixels[y * imageWidth + x] ?? 0) >>> ALPHA_SHIFT !== 0) return true;
  }
  return false;
}

function boxStillTight(pixels: Uint32Array, imageWidth: number, box: PixelBox): boolean {
  return (
    rowOccupied(pixels, imageWidth, box.y, box) &&
    rowOccupied(pixels, imageWidth, box.y + box.height - 1, box) &&
    columnOccupied(pixels, imageWidth, box.x, box) &&
    columnOccupied(pixels, imageWidth, box.x + box.width - 1, box)
  );
}

function insideBox(inner: Rectangle, outer: PixelBox): boolean {
  return (
    inner.x >= outer.x &&
    inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width &&
    inner.y + inner.height <= outer.y + outer.height
  );
}

function cropBox(visible: PixelBox | null, width: number, height: number): PixelBox {
  if (!visible || visible.width * visible.height * CROP_AREA_DIVISOR > width * height) {
    return { x: 0, y: 0, width, height };
  }
  return visible;
}

function unpremultiplyBox(source: Uint32Array, imageWidth: number, box: PixelBox): Uint32Array {
  const target = new Uint32Array(box.width * box.height);
  let at = 0;
  for (let y = box.y; y < box.y + box.height; y++) {
    const row = y * imageWidth + box.x;
    for (let x = 0; x < box.width; x++) {
      const word = source[row + x] ?? 0;
      const alpha = word >>> ALPHA_SHIFT;
      if (alpha === 0 || alpha === 255) {
        target[at++] = word;
        continue;
      }
      const blue = Math.min(255, Math.round(((word & 255) * 255) / alpha));
      const green = Math.min(255, Math.round((((word >>> 8) & 255) * 255) / alpha));
      const red = Math.min(255, Math.round((((word >>> 16) & 255) * 255) / alpha));
      target[at++] = (alpha << ALPHA_SHIFT) | (red << 16) | (green << 8) | blue;
    }
  }
  return target;
}

function encodeBmp(pixels: Uint32Array, width: number, height: number): Buffer {
  const pixelOffset = BMP_FILE_HEADER_SIZE + BMP_HEADER_SIZE;
  const dataLength = pixels.length * BYTES_PER_PIXEL;
  const output = Buffer.alloc(pixelOffset + dataLength);
  output.write("BM");
  output.writeUInt32LE(output.length, 2);
  output.writeUInt32LE(pixelOffset, 10);
  output.writeUInt32LE(BMP_HEADER_SIZE, 14);
  output.writeInt32LE(width, 18);
  output.writeInt32LE(-height, 22);
  output.writeUInt16LE(1, 26);
  output.writeUInt16LE(32, 28);
  output.writeUInt32LE(3, 30);
  output.writeUInt32LE(dataLength, 34);
  output.writeUInt32LE(0x00ff0000, 54);
  output.writeUInt32LE(0x0000ff00, 58);
  output.writeUInt32LE(0x000000ff, 62);
  output.writeUInt32LE(0xff000000, 66);
  output.write("BGRs", 70, "latin1");
  output.writeUInt32LE(4, 122);
  output.set(new Uint8Array(pixels.buffer, pixels.byteOffset, dataLength), pixelOffset);
  return output;
}

function lineReader(onLine: (line: string) => void, onOversize: () => void): (chunk: string) => void {
  let pending = "";
  let skipping = false;
  return (chunk) => {
    let rest = chunk;
    for (;;) {
      const index = rest.indexOf("\n");
      if (index === -1) {
        if (skipping) return;
        pending += rest;
        if (pending.length > MAX_LINE_LENGTH) {
          pending = "";
          skipping = true;
          onOversize();
        }
        return;
      }
      const piece = rest.slice(0, index);
      rest = rest.slice(index + 1);
      if (skipping) {
        skipping = false;
        continue;
      }
      const line = pending + piece;
      pending = "";
      if (line.length > MAX_LINE_LENGTH) onOversize();
      else if (line) onLine(line);
    }
  };
}

function cleanEnvironment(socketPath: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (ENVIRONMENT_NAMES.has(name) || ENVIRONMENT_PREFIXES.some((prefix) => name.startsWith(prefix))) {
      environment[name] = value;
    }
  }
  if (process.env.APPDIR || process.env.APPIMAGE) for (const name of APPIMAGE_VARIABLES) delete environment[name];
  environment.OPENBOT_LAYER_SOCKET = socketPath;
  return environment;
}

function stopChild(child: ChildProcess): Effect.Effect<void> {
  return Effect.callback<void>((resume) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resume(Effect.void);
      return;
    }
    const killer = setTimeout(() => child.kill("SIGKILL"), KILL_DELAY_MS);
    child.once("exit", () => {
      clearTimeout(killer);
      resume(Effect.void);
    });
    child.kill("SIGTERM");
  });
}

interface QuickshellSupervisor {
  exited: () => boolean;
  stop: Effect.Effect<void>;
}

function superviseQuickshell(
  executable: string,
  resourceDirectory: string,
  socketPath: string,
  onGiveUp: () => void,
): QuickshellSupervisor {
  const restarts: number[] = [];
  let child: ChildProcess | null = null;
  let restartTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;

  const start = () => {
    restartTimer = null;
    if (stopped) return;
    const started = spawn(executable, ["-p", resourceDirectory], {
      env: cleanEnvironment(socketPath),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child = started;
    for (const stream of [started.stdout, started.stderr]) {
      stream.setEncoding("utf8");
      stream.on(
        "data",
        lineReader(
          (line) => logger.debug("quickshell:", line),
          () => undefined,
        ),
      );
    }
    started.on("error", (error) => {
      logger.error("Could not start Quickshell:", toLogValue(error));
      if (child === started) child = null;
      if (stopped) return;
      stopped = true;
      onGiveUp();
    });
    started.on("exit", (code, signal) => {
      if (child === started) child = null;
      if (stopped) return;
      logger.warn(`Quickshell exited (code ${code}, signal ${signal}).`);
      const now = Date.now();
      while (restarts.length > 0 && now - (restarts[0] ?? 0) > RESTART_WINDOW_MS) restarts.shift();
      if (restarts.length >= MAX_RESTARTS) {
        logger.error("Quickshell stopped too often. The layer overlay stays off.");
        onGiveUp();
        return;
      }
      restarts.push(now);
      restartTimer = setTimeout(start, RESTART_DELAY_MS);
    });
  };
  start();

  return {
    exited: () => restarts.length > 0,
    stop: Effect.suspend(() => {
      stopped = true;
      if (restartTimer) clearTimeout(restartTimer);
      return child ? stopChild(child) : Effect.void;
    }),
  };
}

function prepareDirectory(directory: string): string | null {
  try {
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    return directory;
  } catch (error) {
    logger.error("Could not make the layer overlay directory:", toLogValue(error));
    return null;
  }
}

const OVERLAY_DIRECTORY_PATTERN = /^openbot-layer-(\d+)$/;

function processRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error instanceof Error && "code" in error && error.code === "ESRCH");
  }
}

function removeStaleDirectories(runtimeDirectory: string): void {
  try {
    for (const name of readdirSync(runtimeDirectory)) {
      const pid = Number(OVERLAY_DIRECTORY_PATTERN.exec(name)?.[1]);
      if (!Number.isSafeInteger(pid) || pid <= 0 || processRunning(pid)) continue;
      try {
        const path = join(runtimeDirectory, name);
        if (lstatSync(path).uid !== process.getuid?.()) continue;
        rmSync(path, { recursive: true, force: true });
      } catch (error) {
        logger.warn(`Could not remove the old layer overlay directory ${name}:`, toLogValue(error));
      }
    }
  } catch (error) {
    logger.warn("Could not remove old layer overlay directories:", toLogValue(error));
  }
}

function removeDirectory(directory: string | null): void {
  if (directory) rmSync(directory, { recursive: true, force: true });
}

function listen(server: Server, socketPath: string): Effect.Effect<boolean> {
  return Effect.callback<boolean>((resume) => {
    const onError = (error: Error) => {
      logger.error("Could not open the layer overlay socket:", toLogValue(error));
      resume(Effect.succeed(false));
    };
    server.once("error", onError);
    server.listen(socketPath, () => {
      server.off("error", onError);
      resume(Effect.succeed(true));
    });
  });
}

function closeServer(server: Server): Effect.Effect<void> {
  return Effect.callback<void>((resume) => {
    if (!server.listening) {
      resume(Effect.void);
      return;
    }
    server.close(() => resume(Effect.void));
  });
}

type InputModifier = NonNullable<MouseInputEvent["modifiers"]>[number];

function modifierNames(modifiers: PointerMessage["modifiers"], buttons: ReadonlySet<string>): InputModifier[] {
  const names: InputModifier[] = [...modifiers];
  if (buttons.has("left")) names.push("leftbuttondown");
  if (buttons.has("middle")) names.push("middlebuttondown");
  if (buttons.has("right")) names.push("rightbuttondown");
  return names;
}

function mouseEvent(message: PointerMessage, buttons: ReadonlySet<string>): MouseInputEvent | MouseWheelInputEvent {
  const base = {
    x: Math.round(message.x),
    y: Math.round(message.y),
    globalX: Math.round(message.globalX),
    globalY: Math.round(message.globalY),
    modifiers: modifierNames(message.modifiers, buttons),
  } as const;
  const button = message.button === "none" ? "left" : message.button;
  const clickCount = Math.max(1, Math.round(message.clicks));
  switch (message.type) {
    case "enter":
      return { ...base, type: "mouseEnter" };
    case "move":
      return { ...base, type: "mouseMove" };
    case "leave":
      return { ...base, type: "mouseLeave" };
    case "down":
      return { ...base, type: "mouseDown", button, clickCount };
    case "up":
      return { ...base, type: "mouseUp", button, clickCount };
    case "wheel":
      return { ...base, type: "mouseWheel", deltaX: message.deltaX, deltaY: message.deltaY, canScroll: true };
  }
}

function keyEvent(message: KeyMessage): KeyboardInputEvent | null {
  const modifiers = [...message.modifiers];
  if (message.type === "char") return message.text ? { type: "char", keyCode: message.text, modifiers } : null;
  if (!message.key) return null;
  return { type: message.type === "down" ? "keyDown" : "keyUp", keyCode: message.key, modifiers };
}

function sameRectangle(left: Rectangle, right: Rectangle): boolean {
  return left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height;
}

export const startLayerOverlay = Effect.fn("LayerOverlay.start")(function* (
  executable: string,
  resourceDirectory: string,
  displays: LayerDisplays,
) {
  const runtimeDirectory = process.env.XDG_RUNTIME_DIR?.trim() || tmpdir();
  removeStaleDirectories(runtimeDirectory);
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() => prepareDirectory(join(runtimeDirectory, `openbot-layer-${process.pid}`))),
    (prepared) => Effect.sync(() => removeDirectory(prepared)),
  );
  const socketPath = directory ? join(directory, "control.sock") : null;
  const surfaces = new Map<BrowserWindow, Surface>();
  const surfacesById = new Map<string, Surface>();
  let client: Socket | null = null;
  let nextId = 1;
  let pointer: Point = { x: 0, y: 0 };
  let pointerStamp = 0;
  let cursorQuery: Promise<void> | null = null;
  let connected = false;
  let gaveUp = false;
  let gateWaiters: (() => void)[] = [];

  const settleGate = () => {
    const waiting = gateWaiters;
    gateWaiters = [];
    for (const resolve of waiting) resolve();
  };

  const skipOverlay = () => {
    if (gaveUp) return false;
    gaveUp = true;
    overlayUnavailable = true;
    settleGate();
    return true;
  };

  const giveUp = () => {
    if (skipOverlay()) recordFailure(executable);
  };

  const firstConnection = Effect.callback<boolean>((resume) => {
    if (connected || gaveUp) {
      resume(Effect.succeed(connected));
      return;
    }
    const resolve = () => resume(Effect.succeed(connected));
    gateWaiters.push(resolve);
    return Effect.sync(() => {
      gateWaiters = gateWaiters.filter((waiting) => waiting !== resolve);
    });
  }).pipe(Effect.timeoutOrElse({ duration: FIRST_CONNECTION_TIMEOUT, orElse: () => Effect.succeed(false) }));

  const refreshPointer = () => {
    if (cursorQuery) return;
    const stamp = pointerStamp;
    cursorQuery = Effect.runPromise(hyprlandCursorPosition(process.env))
      .then((cursor) => {
        if (cursor && stamp === pointerStamp) pointer = { x: Math.round(cursor.x), y: Math.round(cursor.y) };
      })
      .catch(() => undefined)
      .finally(() => {
        cursorQuery = null;
      });
  };

  const send = (message: OutgoingMessage) => {
    if (!client || client.destroyed) return;
    client.write(`${JSON.stringify(message)}\n`);
  };

  const applyRate = (surface: Surface) => {
    if (surface.window.isDestroyed()) return;
    const measured = displays.refreshRate(surface.window.getBounds());
    const frequency = measured > 0 ? measured : UNKNOWN_REFRESH_RATE;
    if (frequency !== surface.refreshRate) {
      surface.refreshRate = frequency;
      logger.info(`Refresh rate of ${surface.id}: ${frequency} Hz`);
    }
    const rate = surface.interactive ? interactiveRate(frequency) : passiveRate(frequency);
    if (rate === surface.appliedRate) return;
    surface.appliedRate = rate;
    logger.debug(`Frame rate of ${surface.id}: ${rate}`);
    surface.window.webContents.setFrameRate(rate);
  };

  const updateInteractivity = (surface: Surface) => {
    const wanted = surface.pointerInside || surface.keyboard || surface.forced;
    if (wanted) {
      if (surface.calmTimer) clearTimeout(surface.calmTimer);
      surface.calmTimer = null;
      surface.interactive = true;
      applyRate(surface);
      return;
    }
    if (!surface.interactive || surface.calmTimer) return;
    surface.calmTimer = setTimeout(() => {
      surface.calmTimer = null;
      surface.interactive = false;
      applyRate(surface);
    }, CALM_DELAY_MS);
  };

  const sendPlace = (surface: Surface) => {
    const bounds = surface.window.getBounds();
    surface.bounds = bounds;
    send({
      msg: "place",
      id: surface.id,
      display: screen.getDisplayMatching(bounds).bounds,
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    });
  };

  const sendSurfaceState = (surface: Surface) => {
    send({ msg: "surface", id: surface.id, kind: surface.kind });
    sendPlace(surface);
    send({ msg: "region", id: surface.id, rects: surface.region });
    send({ msg: "visible", id: surface.id, visible: surface.visible });
    send({ msg: "keyboard", id: surface.id, focused: surface.keyboard });
    send({ msg: "cursor", id: surface.id, shape: surface.cursor });
    if (surface.frame) send(surface.frame);
  };

  const visibleBoxOf = (
    surface: Surface,
    dirty: Rectangle,
    pixels: Uint32Array,
    size: Electron.Size,
    bounds: Rectangle,
  ): PixelBox | null => {
    const previous = surface.visibleBox;
    const unscaled = size.width === bounds.width && size.height === bounds.height;
    const sameSize = surface.visibleSize?.x === size.width && surface.visibleSize?.y === size.height;
    if (previous && unscaled && sameSize && insideBox(dirty, previous) && boxStillTight(pixels, size.width, previous)) {
      return previous;
    }
    return visibleBox(pixels, size.width, size.height);
  };

  const handlePaint = (surface: Surface, dirty: Rectangle, image: Electron.NativeImage) => {
    if (!client || client.destroyed || !directory || surface.window.isDestroyed()) return;
    const bounds = surface.window.getBounds();
    if (!sameRectangle(bounds, surface.bounds)) sendPlace(surface);
    const size = image.getSize();
    if (image.isEmpty() || size.width <= 0 || size.height <= 0) return;
    const bitmap = image.toBitmap();
    if (bitmap.length !== size.width * size.height * BYTES_PER_PIXEL) return;
    try {
      const sequence = surface.frameCount++;
      const path = join(directory, `${surface.id}-${sequence % FRAME_NAME_COUNT}.bmp`);
      const temporaryPath = join(directory, `${surface.id}.tmp`);
      const pixels = pixelWords(bitmap);
      const visible = visibleBoxOf(surface, dirty, pixels, size, bounds);
      surface.visibleBox = visible;
      surface.visibleSize = { x: size.width, y: size.height };
      const box = cropBox(visible, size.width, size.height);
      writeFileSync(temporaryPath, encodeBmp(unpremultiplyBox(pixels, size.width, box), box.width, box.height));
      renameSync(temporaryPath, path);
      surface.frame = {
        msg: "frame",
        id: surface.id,
        path,
        seq: sequence,
        x: box.x,
        y: box.y,
        width: box.width,
        height: box.height,
        imageWidth: size.width,
        imageHeight: size.height,
      };
      send(surface.frame);
    } catch (error) {
      logger.warn("Could not write a layer overlay frame:", toLogValue(error));
    }
  };

  const receive = (line: string) => {
    const message = decodeIncoming(line);
    if (message._tag === "None") {
      logger.debug("Dropped a line from Quickshell that did not decode.");
      return;
    }
    const surface = surfacesById.get(message.value.id);
    if (!surface || surface.window.isDestroyed()) return;
    if (message.value.msg === "key") {
      const event = keyEvent(message.value);
      if (event) surface.window.webContents.sendInputEvent(event);
      return;
    }
    if (message.value.msg === "blur") {
      surface.window.blurWebView();
      return;
    }
    const value = message.value;
    pointer = { x: Math.round(value.globalX), y: Math.round(value.globalY) };
    pointerStamp++;
    if (value.type === "down") {
      surface.buttons.add(value.button);
      surface.window.focusOnWebView();
    }
    if (value.type === "leave") surface.pointerInside = false;
    else if (!surface.pointerInside) surface.pointerInside = true;
    updateInteractivity(surface);
    surface.window.webContents.sendInputEvent(mouseEvent(value, surface.buttons));
    if (value.type === "up") surface.buttons.delete(value.button);
  };

  const accept = (socket: Socket) => {
    client?.destroy();
    client = socket;
    logger.info("Quickshell connected to the layer overlay.");
    connected = true;
    settleGate();
    socket.setEncoding("utf8");
    socket.on(
      "data",
      lineReader(receive, () => logger.debug("Dropped a line from Quickshell that was too long.")),
    );
    socket.on("error", (error) => logger.debug("Layer overlay socket error:", toLogValue(error)));
    socket.on("close", () => {
      if (client === socket) client = null;
    });
    for (const surface of surfaces.values()) {
      sendSurfaceState(surface);
      if (surface.visible && !surface.window.isDestroyed()) surface.window.webContents.invalidate();
    }
  };

  const server = createServer(accept);
  const listening = socketPath
    ? yield* Effect.acquireRelease(listen(server, socketPath), () => closeServer(server))
    : false;

  if (!listening || !socketPath) {
    giveUp();
    return null;
  }
  const supervisor = yield* Effect.acquireRelease(
    Effect.sync(() => superviseQuickshell(executable, resourceDirectory, socketPath, giveUp)),
    (running) => running.stop,
  );
  if (!(yield* firstConnection)) {
    if (supervisor.exited()) giveUp();
    else if (skipOverlay())
      logger.error("Quickshell did not connect in time. The layer overlay stays off this session.");
    return null;
  }

  const resendPlaces = () => {
    for (const surface of surfaces.values()) {
      if (surface.window.isDestroyed()) continue;
      sendPlace(surface);
      applyRate(surface);
    }
  };
  const applyRates = () => {
    for (const surface of surfaces.values()) applyRate(surface);
  };
  const stopWatchingMonitors = displays.onMonitorsChanged(applyRates);
  screen.on("display-metrics-changed", resendPlaces);
  screen.on("display-added", resendPlaces);
  screen.on("display-removed", resendPlaces);

  const detach = (window: BrowserWindow) => {
    const surface = surfaces.get(window);
    if (!surface) return;
    surface.dispose();
    if (surface.calmTimer) clearTimeout(surface.calmTimer);
    surfaces.delete(window);
    surfacesById.delete(surface.id);
    send({ msg: "remove", id: surface.id });
  };

  const attach = (window: BrowserWindow, kind: LayerSurfaceKind) => {
    if (surfaces.has(window) || window.isDestroyed()) return;
    const contents = window.webContents;
    if (!contents.isOffscreen()) {
      logger.warn("The layer overlay needs an offscreen window.");
      return;
    }
    const surface: Surface = {
      id: `${kind}-${nextId++}`,
      kind,
      window,
      bounds: window.getBounds(),
      region: [],
      visible: true,
      keyboard: false,
      forced: false,
      pointerInside: false,
      interactive: false,
      calmTimer: null,
      appliedRate: 0,
      refreshRate: 0,
      cursor: "default",
      frame: null,
      frameCount: 0,
      visibleBox: null,
      visibleSize: null,
      buttons: new Set(),
      dispose: () => undefined,
    };
    const onPaint = (_event: Electron.Event, dirty: Rectangle, image: Electron.NativeImage) =>
      handlePaint(surface, dirty, image);
    const onCursor = (_event: Electron.Event, type: string) => {
      surface.cursor = type;
      send({ msg: "cursor", id: surface.id, shape: type });
    };
    const onPlace = () => sendPlace(surface);
    const onClosed = () => detach(window);
    contents.on("paint", onPaint);
    contents.on("cursor-changed", onCursor);
    window.on("move", onPlace);
    window.on("resize", onPlace);
    window.once("closed", onClosed);
    surface.dispose = () => {
      if (!contents.isDestroyed()) {
        contents.off("paint", onPaint);
        contents.off("cursor-changed", onCursor);
      }
      if (!window.isDestroyed()) {
        window.off("move", onPlace);
        window.off("resize", onPlace);
        window.off("closed", onClosed);
      }
    };
    surfaces.set(window, surface);
    surfacesById.set(surface.id, surface);
    applyRate(surface);
    sendSurfaceState(surface);
  };

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stopWatchingMonitors();
      screen.off("display-metrics-changed", resendPlaces);
      screen.off("display-added", resendPlaces);
      screen.off("display-removed", resendPlaces);
      for (const window of [...surfaces.keys()]) detach(window);
      client?.destroy();
    }),
  );

  const overlay: LayerOverlay = {
    attach,
    detach,
    setInputRegion(window, rects) {
      const surface = surfaces.get(window);
      if (!surface) return;
      surface.region = rects.map((rect) => ({ ...rect }));
      send({ msg: "region", id: surface.id, rects: surface.region });
    },
    setVisible(window, visible) {
      const surface = surfaces.get(window);
      if (!surface || window.isDestroyed() || surface.visible === visible) return;
      surface.visible = visible;
      send({ msg: "visible", id: surface.id, visible });
      if (!visible) {
        window.webContents.stopPainting();
        return;
      }
      window.webContents.startPainting();
      window.webContents.invalidate();
    },
    setKeyboardFocus(window, focused) {
      const surface = surfaces.get(window);
      if (!surface || surface.keyboard === focused) return;
      surface.keyboard = focused;
      send({ msg: "keyboard", id: surface.id, focused });
      if (focused && !window.isDestroyed()) window.focusOnWebView();
      updateInteractivity(surface);
    },
    setInteractive(window, interactive) {
      const surface = surfaces.get(window);
      if (!surface) return;
      surface.forced = interactive;
      updateInteractivity(surface);
    },
    cursorScreenPoint: () => {
      refreshPointer();
      return { ...pointer };
    },
  };
  return overlay;
});
