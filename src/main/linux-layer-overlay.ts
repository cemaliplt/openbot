import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, chmodSync, constants, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createOpenBotLogger, toLogValue } from "@openbot/logging";
import { Effect, Schema } from "effect";
import {
  type BrowserWindow,
  type KeyboardInputEvent,
  type MouseInputEvent,
  type MouseWheelInputEvent,
  type Point,
  type Rectangle,
  screen,
} from "electron";

const logger = createOpenBotLogger("linux-layer-overlay");

const MAX_FPS = 120;
const PASSIVE_FPS = 30;
const UNKNOWN_REFRESH_RATE = 60;
const CALM_DELAY_MS = 1_000;
const MAX_LINE_LENGTH = 256 * 1024;
const FRAME_NAME_COUNT = 3;
const RESTART_WINDOW_MS = 60_000;
const MAX_RESTARTS = 3;
const RESTART_DELAY_MS = 500;
const KILL_DELAY_MS = 1_500;
const BMP_HEADER_SIZE = 124;
const BMP_FILE_HEADER_SIZE = 14;
const BYTES_PER_PIXEL = 4;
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
  width: number;
  height: number;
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
  cursor: string;
  frame: FrameMessage | null;
  frameCount: number;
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

function unpremultiplyInto(target: Buffer, offset: number, source: Buffer): void {
  for (let index = 0; index < source.length; index += BYTES_PER_PIXEL) {
    const alpha = source[index + 3] ?? 0;
    const at = offset + index;
    if (alpha === 0 || alpha === 255) {
      target[at] = source[index] ?? 0;
      target[at + 1] = source[index + 1] ?? 0;
      target[at + 2] = source[index + 2] ?? 0;
      target[at + 3] = alpha;
      continue;
    }
    target[at] = Math.min(255, Math.round(((source[index] ?? 0) * 255) / alpha));
    target[at + 1] = Math.min(255, Math.round(((source[index + 1] ?? 0) * 255) / alpha));
    target[at + 2] = Math.min(255, Math.round(((source[index + 2] ?? 0) * 255) / alpha));
    target[at + 3] = alpha;
  }
}

function encodeBmp(bitmap: Buffer, width: number, height: number): Buffer {
  const pixelOffset = BMP_FILE_HEADER_SIZE + BMP_HEADER_SIZE;
  const output = Buffer.alloc(pixelOffset + bitmap.length);
  output.write("BM");
  output.writeUInt32LE(output.length, 2);
  output.writeUInt32LE(pixelOffset, 10);
  output.writeUInt32LE(BMP_HEADER_SIZE, 14);
  output.writeInt32LE(width, 18);
  output.writeInt32LE(-height, 22);
  output.writeUInt16LE(1, 26);
  output.writeUInt16LE(32, 28);
  output.writeUInt32LE(3, 30);
  output.writeUInt32LE(bitmap.length, 34);
  output.writeUInt32LE(0x00ff0000, 54);
  output.writeUInt32LE(0x0000ff00, 58);
  output.writeUInt32LE(0x000000ff, 62);
  output.writeUInt32LE(0xff000000, 66);
  output.write("BGRs", 70, "latin1");
  output.writeUInt32LE(4, 122);
  unpremultiplyInto(output, pixelOffset, bitmap);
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
  const environment: NodeJS.ProcessEnv = { ...process.env };
  for (const name of APPIMAGE_VARIABLES) delete environment[name];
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
  stop: Effect.Effect<void>;
}

function superviseQuickshell(executable: string, resourceDirectory: string, socketPath: string): QuickshellSupervisor {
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
    started.on("error", (error) => logger.warn("Could not start Quickshell:", toLogValue(error)));
    started.on("exit", (code, signal) => {
      if (child === started) child = null;
      if (stopped) return;
      logger.warn(`Quickshell exited (code ${code}, signal ${signal}).`);
      const now = Date.now();
      while (restarts.length > 0 && now - (restarts[0] ?? 0) > RESTART_WINDOW_MS) restarts.shift();
      if (restarts.length >= MAX_RESTARTS) {
        logger.error("Quickshell stopped too often. The layer overlay stays off.");
        return;
      }
      restarts.push(now);
      restartTimer = setTimeout(start, RESTART_DELAY_MS);
    });
  };
  start();

  return {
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
      rmSync(join(runtimeDirectory, name), { recursive: true, force: true });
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

  const send = (message: OutgoingMessage) => {
    if (!client || client.destroyed) return;
    client.write(`${JSON.stringify(message)}\n`);
  };

  const refreshRate = (surface: Surface) =>
    screen.getDisplayMatching(surface.window.getBounds()).displayFrequency ?? UNKNOWN_REFRESH_RATE;

  const applyRate = (surface: Surface) => {
    if (surface.window.isDestroyed()) return;
    const frequency = refreshRate(surface);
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

  const handlePaint = (surface: Surface, image: Electron.NativeImage) => {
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
      writeFileSync(temporaryPath, encodeBmp(bitmap, size.width, size.height));
      renameSync(temporaryPath, path);
      surface.frame = { msg: "frame", id: surface.id, path, seq: sequence, width: size.width, height: size.height };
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

  if (listening && socketPath) {
    yield* Effect.acquireRelease(
      Effect.sync(() => superviseQuickshell(executable, resourceDirectory, socketPath)),
      (running) => running.stop,
    );
  }

  const resendPlaces = () => {
    for (const surface of surfaces.values()) {
      if (surface.window.isDestroyed()) continue;
      sendPlace(surface);
      applyRate(surface);
    }
  };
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
      cursor: "default",
      frame: null,
      frameCount: 0,
      buttons: new Set(),
      dispose: () => undefined,
    };
    const onPaint = (_event: Electron.Event, _dirty: Rectangle, image: Electron.NativeImage) =>
      handlePaint(surface, image);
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
    cursorScreenPoint: () => ({ ...pointer }),
  };
  return overlay;
});
