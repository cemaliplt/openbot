import QtQuick
import Quickshell
import Quickshell.Wayland

PanelWindow {
  id: win

  required property string surfaceId
  required property string kind

  property var display: ({ x: 0, y: 0, width: 0, height: 0 })
  property real placeX: 0
  property real placeY: 0
  property real placeWidth: 0
  property real placeHeight: 0
  property var rects: []
  property bool shown: true
  property bool wantsKeyboard: false
  property bool grabbing: false
  property string cursorName: "default"
  property int current: 0
  property int loadIndex: 1
  property int lastSeq: -1
  property int clicks: 1
  property real lastPressTime: 0
  property real lastPressX: 0
  property real lastPressY: 0
  property int lastPressButton: 0
  readonly property real doubleClickDistance: 5
  readonly property real pixelRatio: screen && screen.devicePixelRatio > 0 ? screen.devicePixelRatio : 1
  readonly property real offsetX: placeX - display.x
  readonly property real offsetY: placeY - display.y

  signal outgoing(var message)

  function snap(value) {
    return Math.round(value * pixelRatio) / pixelRatio
  }

  function countClicks(mouse) {
    const now = Date.now()
    const near = Math.abs(mouse.x - lastPressX) <= doubleClickDistance && Math.abs(mouse.y - lastPressY) <= doubleClickDistance
    if (mouse.button === lastPressButton && near && now - lastPressTime <= Application.styleHints.mouseDoubleClickInterval) clicks += 1
    else clicks = 1
    lastPressTime = now
    lastPressX = mouse.x
    lastPressY = mouse.y
    lastPressButton = mouse.button
  }

  function nearestScreen(wanted, screens) {
    let best = null
    let bestDistance = Infinity
    for (const candidate of screens) {
      const distance = Math.abs(candidate.x - wanted.x) + Math.abs(candidate.y - wanted.y)
        + Math.abs(candidate.width - wanted.width) + Math.abs(candidate.height - wanted.height)
      if (distance < bestDistance) {
        best = candidate
        bestDistance = distance
      }
    }
    return best
  }

  function place(message) {
    display = message.display
    placeX = message.x
    placeY = message.y
    placeWidth = message.width
    placeHeight = message.height
  }

  function show(message) {
    const target = loadIndex === 0 ? first : second
    const scaleX = message.imageWidth > 0 ? placeWidth / message.imageWidth : 1
    const scaleY = message.imageHeight > 0 ? placeHeight / message.imageHeight : 1
    target.frameSeq = message.seq
    target.scaled = message.imageWidth !== placeWidth || message.imageHeight !== placeHeight
    target.boxX = message.x * scaleX
    target.boxY = message.y * scaleY
    target.boxWidth = message.width * scaleX
    target.boxHeight = message.height * scaleY
    target.source = "file://" + message.path + "?" + message.seq
  }

  function loaded(index, seq) {
    current = index
    loadIndex = 1 - index
    lastSeq = seq
  }

  function chromiumCursor(name) {
    switch (name) {
    case "pointer": return Qt.PointingHandCursor
    case "text":
    case "ibeam":
    case "vertical-text": return Qt.IBeamCursor
    case "crosshair": return Qt.CrossCursor
    case "wait": return Qt.WaitCursor
    case "progress": return Qt.BusyCursor
    case "help": return Qt.WhatsThisCursor
    case "move":
    case "all-scroll": return Qt.SizeAllCursor
    case "ew-resize":
    case "e-resize":
    case "w-resize":
    case "col-resize": return Qt.SizeHorCursor
    case "ns-resize":
    case "n-resize":
    case "s-resize":
    case "row-resize": return Qt.SizeVerCursor
    case "nesw-resize":
    case "ne-resize":
    case "sw-resize": return Qt.SizeBDiagCursor
    case "nwse-resize":
    case "nw-resize":
    case "se-resize": return Qt.SizeFDiagCursor
    case "not-allowed":
    case "no-drop": return Qt.ForbiddenCursor
    case "grab": return Qt.OpenHandCursor
    case "grabbing": return Qt.ClosedHandCursor
    case "none": return Qt.BlankCursor
    default: return Qt.ArrowCursor
    }
  }

  function modifierNames(modifiers) {
    const names = []
    if (modifiers & Qt.ShiftModifier) names.push("shift")
    if (modifiers & Qt.ControlModifier) names.push("control")
    if (modifiers & Qt.AltModifier) names.push("alt")
    if (modifiers & Qt.MetaModifier) names.push("meta")
    return names
  }

  function buttonName(button) {
    if (button === Qt.LeftButton) return "left"
    if (button === Qt.MiddleButton) return "middle"
    if (button === Qt.RightButton) return "right"
    return "none"
  }

  function sendPointer(type, x, y, button, count, deltaX, deltaY, modifiers) {
    outgoing({
      msg: "pointer",
      id: surfaceId,
      type: type,
      x: x,
      y: y,
      globalX: placeX + x,
      globalY: placeY + y,
      button: button,
      clicks: count,
      deltaX: deltaX,
      deltaY: deltaY,
      modifiers: modifierNames(modifiers)
    })
  }

  function keyName(key) {
    switch (key) {
    case Qt.Key_Return:
    case Qt.Key_Enter: return "Return"
    case Qt.Key_Escape: return "Escape"
    case Qt.Key_Backspace: return "Backspace"
    case Qt.Key_Tab:
    case Qt.Key_Backtab: return "Tab"
    case Qt.Key_Delete: return "Delete"
    case Qt.Key_Up: return "Up"
    case Qt.Key_Down: return "Down"
    case Qt.Key_Left: return "Left"
    case Qt.Key_Right: return "Right"
    case Qt.Key_Home: return "Home"
    case Qt.Key_End: return "End"
    case Qt.Key_PageUp: return "PageUp"
    case Qt.Key_PageDown: return "PageDown"
    case Qt.Key_Space: return "Space"
    }
    if (key >= Qt.Key_A && key <= Qt.Key_Z) return String.fromCharCode(key)
    if (key >= Qt.Key_0 && key <= Qt.Key_9) return String.fromCharCode(key)
    return ""
  }

  function typedText(text) {
    if (text.length === 0) return ""
    if (text === "\r" || text === "\n") return "\r"
    const code = text.charCodeAt(0)
    if (code < 32 || code === 127) return ""
    return text
  }

  function sendKey(type, key, text, modifiers) {
    outgoing({
      msg: "key",
      id: surfaceId,
      type: type,
      key: key,
      text: text,
      modifiers: modifierNames(modifiers)
    })
  }

  onWantsKeyboardChanged: {
    grabbing = wantsKeyboard
    if (wantsKeyboard) {
      grabRelease.restart()
      keys.forceActiveFocus()
    } else {
      grabRelease.stop()
    }
  }

  screen: nearestScreen(display, Quickshell.screens)
  visible: shown && display.width > 0
  color: "transparent"
  exclusionMode: ExclusionMode.Ignore
  anchors {
    top: true
    bottom: true
    left: true
    right: true
  }
  WlrLayershell.layer: WlrLayer.Overlay
  WlrLayershell.namespace: kind === "dock" ? "openbot-dock" : "openbot-island"
  WlrLayershell.keyboardFocus: !wantsKeyboard ? WlrKeyboardFocus.None
    : grabbing ? WlrKeyboardFocus.Exclusive : WlrKeyboardFocus.OnDemand
  mask: Region {
    regions: maskRegions.instances
  }

  Variants {
    id: maskRegions
    model: win.rects
    Region {
      required property var modelData
      x: Math.round(modelData.x + win.offsetX)
      y: Math.round(modelData.y + win.offsetY)
      width: Math.round(modelData.width)
      height: Math.round(modelData.height)
    }
  }

  Timer {
    id: grabRelease
    interval: 150
    onTriggered: win.grabbing = false
  }

  Item {
    id: content
    anchors.fill: parent

    Image {
      id: first
      property int frameSeq: -1
      property bool scaled: false
      property real boxX: 0
      property real boxY: 0
      property real boxWidth: win.placeWidth
      property real boxHeight: win.placeHeight
      x: win.snap(win.offsetX + boxX)
      y: win.snap(win.offsetY + boxY)
      width: win.snap(boxWidth)
      height: win.snap(boxHeight)
      cache: false
      asynchronous: true
      smooth: scaled
      visible: win.current === 0
      onStatusChanged: if (status === Image.Ready) win.loaded(0, frameSeq)
    }

    Image {
      id: second
      property int frameSeq: -1
      property bool scaled: false
      property real boxX: 0
      property real boxY: 0
      property real boxWidth: win.placeWidth
      property real boxHeight: win.placeHeight
      x: win.snap(win.offsetX + boxX)
      y: win.snap(win.offsetY + boxY)
      width: win.snap(boxWidth)
      height: win.snap(boxHeight)
      cache: false
      asynchronous: true
      smooth: scaled
      visible: win.current === 1
      onStatusChanged: if (status === Image.Ready) win.loaded(1, frameSeq)
    }

    MouseArea {
      x: win.offsetX
      y: win.offsetY
      width: win.placeWidth
      height: win.placeHeight
      hoverEnabled: true
      acceptedButtons: Qt.AllButtons
      cursorShape: win.chromiumCursor(win.cursorName)
      onEntered: win.sendPointer("enter", mouseX, mouseY, "none", 0, 0, 0, 0)
      onExited: win.sendPointer("leave", mouseX, mouseY, "none", 0, 0, 0, 0)
      onPositionChanged: mouse => win.sendPointer("move", mouse.x, mouse.y, "none", 0, 0, 0, mouse.modifiers)
      onPressed: mouse => {
        win.countClicks(mouse)
        keys.forceActiveFocus()
        win.sendPointer("down", mouse.x, mouse.y, win.buttonName(mouse.button), win.clicks, 0, 0, mouse.modifiers)
      }
      onReleased: mouse => win.sendPointer("up", mouse.x, mouse.y, win.buttonName(mouse.button), win.clicks, 0, 0,
        mouse.modifiers)
      onWheel: wheel => {
        win.sendPointer("wheel", wheel.x, wheel.y, "none", 0, wheel.angleDelta.x, wheel.angleDelta.y, wheel.modifiers)
        wheel.accepted = true
      }
    }

    FocusScope {
      id: keys
      anchors.fill: parent
      focus: true
      onActiveFocusChanged: {
        if (activeFocus || !win.wantsKeyboard || win.grabbing) return
        win.outgoing({ msg: "blur", id: win.surfaceId })
      }
      Keys.onPressed: event => {
        const name = win.keyName(event.key)
        if (name !== "") win.sendKey("down", name, "", event.modifiers)
        const text = win.typedText(event.text)
        if (text !== "") win.sendKey("char", "", text, event.modifiers)
        event.accepted = true
      }
      Keys.onReleased: event => {
        const name = win.keyName(event.key)
        if (name !== "" && !event.isAutoRepeat) win.sendKey("up", name, "", event.modifiers)
        event.accepted = true
      }
    }
  }
}
