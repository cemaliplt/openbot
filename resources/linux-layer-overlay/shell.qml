import QtQuick
import Quickshell
import Quickshell.Io

ShellRoot {
  id: root

  property var surfaces: ({})
  property bool everConnected: false
  readonly property bool harness: Quickshell.env("OPENBOT_LAYER_HARNESS") === "1"

  function trace(text) {
    if (harness) console.log("openbot-layer " + text)
  }

  function transmit(message) {
    if (!socket.connected) return
    socket.write(JSON.stringify(message) + "\n")
    socket.flush()
  }

  function receive(line) {
    let message
    try {
      message = JSON.parse(line)
    } catch (error) {
      return
    }
    if (message.msg === "surface") {
      if (root.surfaces[message.id]) return
      const created = surfaceComponent.createObject(root, { surfaceId: message.id, kind: message.kind })
      if (!created) return
      created.outgoing.connect(root.transmit)
      root.surfaces[message.id] = created
      root.trace("surface " + message.id + " " + message.kind)
      return
    }
    const surface = root.surfaces[message.id]
    if (!surface) return
    if (message.msg === "remove") {
      delete root.surfaces[message.id]
      surface.destroy()
      root.trace("remove " + message.id)
    } else if (message.msg === "place") {
      surface.place(message)
    } else if (message.msg === "frame") {
      surface.show(message)
    } else if (message.msg === "region") {
      surface.rects = message.rects
    } else if (message.msg === "visible") {
      surface.shown = message.visible
    } else if (message.msg === "keyboard") {
      surface.wantsKeyboard = message.focused
    } else if (message.msg === "cursor") {
      surface.cursorName = message.shape
    }
  }

  Component {
    id: surfaceComponent
    Surface {}
  }

  Socket {
    id: socket
    path: Quickshell.env("OPENBOT_LAYER_SOCKET")
    connected: true
    parser: SplitParser {
      onRead: line => root.receive(line)
    }
    onConnectedChanged: {
      if (connected) {
        root.everConnected = true
        root.trace("connected")
      } else if (root.everConnected) {
        Qt.quit()
      }
    }
    onError: Qt.quit()
  }
}
