import { Effect } from "effect";
import { type Display, type Rectangle, screen } from "electron";
import { type HyprlandMonitor, hyprlandMonitors, watchHyprlandEvents } from "./linux-hyprland-overlay";

const POSITION_TOLERANCE = 2;
const MONITOR_EVENTS = ["monitoradded", "monitorremoved", "openlayer", "closelayer"];

export interface LayerDisplays {
  getAllDisplays: () => Display[];
  getPrimaryDisplay: () => Display;
  getDisplayMatching: (rect: Rectangle) => Display;
  refreshRate: (rect: Rectangle) => number;
  onMonitorsChanged: (listener: () => void) => () => void;
  dispose: () => void;
}

function sameMonitor(monitor: HyprlandMonitor, bounds: Rectangle): boolean {
  const scale = monitor.scale > 0 ? monitor.scale : 1;
  return (
    Math.abs(monitor.x - bounds.x) <= POSITION_TOLERANCE &&
    Math.abs(monitor.y - bounds.y) <= POSITION_TOLERANCE &&
    Math.abs(monitor.width / scale - bounds.width) <= POSITION_TOLERANCE &&
    Math.abs(monitor.height / scale - bounds.height) <= POSITION_TOLERANCE
  );
}

function withReservedSpace(display: Display, monitors: readonly HyprlandMonitor[]): Display {
  const monitor = monitors.find((candidate) => sameMonitor(candidate, display.bounds));
  if (!monitor) return display;
  const [left, top, right, bottom] = monitor.reserved;
  const { bounds } = display;
  return {
    ...display,
    workArea: {
      x: bounds.x + left,
      y: bounds.y + top,
      width: Math.max(1, bounds.width - left - right),
      height: Math.max(1, bounds.height - top - bottom),
    },
  };
}

export const startLayerDisplays = Effect.fn("LayerDisplays.start")(function* (environment: NodeJS.ProcessEnv) {
  let monitors: readonly HyprlandMonitor[] = [];
  const listeners = new Set<() => void>();
  const refresh = () =>
    Effect.runPromise(hyprlandMonitors(environment)).then((read) => {
      if (!read) return;
      monitors = read;
      for (const listener of listeners) listener();
    });
  yield* Effect.promise(refresh);
  const stopWatching = watchHyprlandEvents(environment, MONITOR_EVENTS, () => void refresh());
  const onScreen = () => void refresh();
  screen.on("display-added", onScreen);
  screen.on("display-removed", onScreen);
  screen.on("display-metrics-changed", onScreen);
  const displays: LayerDisplays = {
    getAllDisplays: () => screen.getAllDisplays().map((display) => withReservedSpace(display, monitors)),
    getPrimaryDisplay: () => withReservedSpace(screen.getPrimaryDisplay(), monitors),
    getDisplayMatching: (rect) => withReservedSpace(screen.getDisplayMatching(rect), monitors),
    refreshRate: (rect) => {
      const display = screen.getDisplayMatching(rect);
      const monitor = monitors.find((candidate) => sameMonitor(candidate, display.bounds));
      const monitorRate = monitor?.refreshRate ?? 0;
      if (monitorRate > 0) return monitorRate;
      return display.displayFrequency > 0 ? display.displayFrequency : 0;
    },
    onMonitorsChanged: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose: () => {
      listeners.clear();
      stopWatching();
      screen.off("display-added", onScreen);
      screen.off("display-removed", onScreen);
      screen.off("display-metrics-changed", onScreen);
    },
  };
  return displays;
});
