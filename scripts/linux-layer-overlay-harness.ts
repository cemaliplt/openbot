import { createInterface } from "node:readline";
import { Effect, Exit, Schema, Scope } from "effect";
import { app, BrowserWindow } from "electron";
import { type LayerDisplays, startLayerDisplays } from "../src/main/linux-layer-displays";
import {
  type LayerOverlay,
  type LayerSurfaceKind,
  layerOverlayUnavailable,
  startLayerOverlay,
} from "../src/main/linux-layer-overlay";
import {
  aboveAppsScreenSupport,
  aboveAppsWindowKind,
  layerOverlayChosen,
  xWaylandRelaunchForAboveApps,
} from "../src/main/linux-wayland-output";

const PAGE = `<!doctype html><html><head><style>
html,body{margin:0;background:transparent}
#box{position:absolute;left:20px;top:10px;width:200px;height:60px;background:#336699}
#button{position:absolute;left:0;top:0;width:100px;height:60px;border:0;padding:0;background:#cc3333}
#field{position:absolute;left:110px;top:10px;width:80px;height:40px;border:0;padding:0;outline:none;background:#ffffff;font-size:20px}
</style></head><body><div id="box"><button id="button"></button><input id="field"></div><script>
window.state={clicks:0,text:"",blurs:0};
document.getElementById("button").addEventListener("click",()=>{window.state.clicks++});
const field=document.getElementById("field");
field.addEventListener("input",()=>{window.state.text=field.value});
window.addEventListener("blur",()=>{window.state.blurs++});
</script></body></html>`;

const Command = Schema.Union([
  Schema.Struct({
    id: Schema.Number,
    op: Schema.Literal("detect"),
    signature: Schema.Boolean,
    ozone: Schema.String,
    optOut: Schema.Boolean,
    path: Schema.String,
  }),
  Schema.Struct({ id: Schema.Number, op: Schema.Literal("start"), executable: Schema.String }),
  Schema.Struct({ id: Schema.Number, op: Schema.Literal("attach"), kind: Schema.Literals(["island", "dock"]) }),
  Schema.Struct({ id: Schema.Number, op: Schema.Literal("region") }),
  Schema.Struct({ id: Schema.Number, op: Schema.Literal("page") }),
  Schema.Struct({ id: Schema.Number, op: Schema.Literal("events") }),
  Schema.Struct({ id: Schema.Number, op: Schema.Literal("visible"), visible: Schema.Boolean }),
  Schema.Struct({ id: Schema.Number, op: Schema.Literal("close") }),
  Schema.Struct({ id: Schema.Number, op: Schema.Literal("quit") }),
]);
type Command = typeof Command.Type;

const decodeCommand = Schema.decodeUnknownSync(Schema.fromJsonString(Command));
const resourceDirectory = process.env.OPENBOT_E2E_RESOURCES ?? "";

const scope = Scope.makeUnsafe();
const windows: BrowserWindow[] = [];
let overlay: LayerOverlay | null = null;
let displays: LayerDisplays | null = null;
const paintEvents: string[] = [];

function answer(id: number, json: string): void {
  process.stdout.write(`@@{"id":${id},"value":${json}}\n`);
}

function detect(command: Extract<Command, { op: "detect" }>) {
  const saved = {
    signature: process.env.HYPRLAND_INSTANCE_SIGNATURE,
    optOut: process.env.OPENBOT_LAYER_OVERLAY,
    path: process.env.PATH,
    display: process.env.DISPLAY,
    ozone: app.commandLine.getSwitchValue("ozone-platform"),
  };
  if (command.signature) process.env.HYPRLAND_INSTANCE_SIGNATURE = "e2e_layer";
  else delete process.env.HYPRLAND_INSTANCE_SIGNATURE;
  if (command.optOut) process.env.OPENBOT_LAYER_OVERLAY = "0";
  else delete process.env.OPENBOT_LAYER_OVERLAY;
  process.env.PATH = command.path;
  process.env.DISPLAY = ":99";
  app.commandLine.removeSwitch("ozone-platform");
  app.commandLine.appendSwitch("ozone-platform", command.ozone);
  const result = {
    chosen: layerOverlayChosen(process.env),
    kind: aboveAppsWindowKind(false),
    support: aboveAppsScreenSupport() ?? null,
    relaunch: xWaylandRelaunchForAboveApps(process.env, app.getPath("userData")),
  };
  if (saved.display === undefined) delete process.env.DISPLAY;
  else process.env.DISPLAY = saved.display;
  if (saved.signature === undefined) delete process.env.HYPRLAND_INSTANCE_SIGNATURE;
  else process.env.HYPRLAND_INSTANCE_SIGNATURE = saved.signature;
  if (saved.optOut === undefined) delete process.env.OPENBOT_LAYER_OVERLAY;
  else process.env.OPENBOT_LAYER_OVERLAY = saved.optOut;
  process.env.PATH = saved.path;
  app.commandLine.removeSwitch("ozone-platform");
  app.commandLine.appendSwitch("ozone-platform", saved.ozone);
  return result;
}

async function start(executable: string) {
  const began = Date.now();
  displays = await Effect.runPromise(startLayerDisplays(process.env));
  overlay = await Effect.runPromise(
    startLayerOverlay(executable, resourceDirectory, displays).pipe(Scope.provide(scope)),
  );
  const elapsedMs = Date.now() - began;
  if (!overlay) {
    displays.dispose();
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
  return { overlay: overlay !== null, unavailable: layerOverlayUnavailable(), elapsedMs };
}

async function attach(kind: LayerSurfaceKind) {
  const window = new BrowserWindow({
    x: 40,
    y: 30,
    width: 400,
    height: 200,
    show: false,
    transparent: true,
    frame: false,
    webPreferences: { offscreen: true },
  });
  windows.push(window);
  const contents = window.webContents;
  const setFrameRate = contents.setFrameRate.bind(contents);
  contents.setFrameRate = (rate) => {
    paintEvents.push(`rate:${rate}`);
    setFrameRate(rate);
  };
  const stopPainting = contents.stopPainting.bind(contents);
  contents.stopPainting = () => {
    paintEvents.push("stop");
    stopPainting();
  };
  await window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`);
  overlay?.attach(window, kind);
  return { attached: overlay !== null, width: 400, height: 200 };
}

async function pageState(): Promise<string> {
  const window = windows[0];
  if (!window) return "{}";
  return window.webContents.executeJavaScript("JSON.stringify(window.state)");
}

async function run(command: Command): Promise<string> {
  switch (command.op) {
    case "detect":
      return JSON.stringify(detect(command));
    case "start":
      return JSON.stringify(await start(command.executable));
    case "attach":
      return JSON.stringify(await attach(command.kind));
    case "region": {
      const window = windows[0];
      if (window) overlay?.setInputRegion(window, [{ x: 20, y: 10, width: 200, height: 60 }]);
      return "true";
    }
    case "page":
      return JSON.stringify(await pageState());
    case "events":
      return JSON.stringify(paintEvents);
    case "visible": {
      const window = windows[0];
      if (window) overlay?.setVisible(window, command.visible);
      return "true";
    }
    case "close":
      displays?.dispose();
      await Effect.runPromise(Scope.close(scope, Exit.void));
      return JSON.stringify({ unavailable: layerOverlayUnavailable() });
    case "quit":
      displays?.dispose();
      await Effect.runPromise(Scope.close(scope, Exit.void));
      for (const window of windows) if (!window.isDestroyed()) window.destroy();
      setImmediate(() => app.exit(0));
      return "true";
  }
}

app.disableHardwareAcceleration();
void app.whenReady().then(() => {
  process.stdout.write("@@ready\n");
  createInterface({ input: process.stdin }).on("line", (line) => {
    const command = decodeCommand(line);
    void run(command).then((value) => answer(command.id, value));
  });
});
