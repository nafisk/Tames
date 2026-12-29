import Foundation
import GameController

// Node supplies a private, full-duplex socket. Never write to the terminal.
let channel: Int32 = 3
var address = sockaddr()
var size = socklen_t(MemoryLayout.size(ofValue: address))
guard getsockname(channel, &address, &size) == 0, address.sa_family == AF_UNIX else { exit(1) }

func sendLine(_ line: String) {
    let bytes = Array((line + "\n").utf8)
    guard write(channel, bytes, bytes.count) == bytes.count else { exit(1) }
}

var active: GCController?
var device = 0
var sequence = 0

func report(_ held: [String]?) {
    sequence += 1
    let buttons = held?.joined(separator: ",") ?? "disconnected"
    sendLine("\(device) \(sequence) \(buttons)")
}

func connect(_ controller: GCController) {
    guard active == nil, let pad = controller.extendedGamepad,
          let options = pad.buttonOptions, let click = pad.leftThumbstickButton else { return }
    active = controller
    device += 1
    let id = device
    let buttons = [
        ("south", pad.buttonA), ("east", pad.buttonB), ("west", pad.buttonX), ("north", pad.buttonY),
        ("leftShoulder", pad.leftShoulder), ("rightShoulder", pad.rightShoulder),
        ("menu", pad.buttonMenu), ("options", options), ("leftStick", click)
    ]
    // Track analog holds separately so the D-pad cannot latch a drifting stick.
    var analog = Set<String>()
    func pressed(_ name: String, _ value: Float) -> Bool {
        let down = analog.contains(name) ? value > 0.35 : value >= 0.55
        if down { analog.insert(name) } else { analog.remove(name) }
        return down
    }
    var previous: [String]?
    func sample() {
        guard active === controller, device == id else { return }
        let x = pad.leftThumbstick.xAxis.value, y = pad.leftThumbstick.yAxis.value
        var held = [String]()
        if pressed("up", y) || pad.dpad.up.isPressed { held.append("up") }
        if pressed("down", -y) || pad.dpad.down.isPressed { held.append("down") }
        if pressed("left", -x) || pad.dpad.left.isPressed { held.append("left") }
        if pressed("right", x) || pad.dpad.right.isPressed { held.append("right") }
        held += buttons.compactMap { $0.1.isPressed ? $0.0 : nil }
        if pressed("rightTrigger", pad.rightTrigger.value) { held.append("rightTrigger") }
        if previous != held {
            previous = held
            report(held)
        }
    }
    controller.handlerQueue = .main
    pad.valueChangedHandler = { _, _ in sample() }
    sample()
}

func monitor() {
    GCController.shouldMonitorBackgroundEvents = true
    let center = NotificationCenter.default
    _ = center.addObserver(forName: .GCControllerDidConnect, object: nil, queue: .main) { note in
        if let controller = note.object as? GCController { connect(controller) }
    }
    _ = center.addObserver(forName: .GCControllerDidDisconnect, object: nil, queue: .main) { note in
        guard let controller = note.object as? GCController, active === controller else { return }
        controller.extendedGamepad?.valueChangedHandler = nil
        active = nil
        report(nil)
    }
    GCController.controllers().forEach(connect)
}

// Wait for explicit admission. The same read source catches EOF even when
// no controller is attached and no further snapshots will be written.
let reader = DispatchSource.makeReadSource(fileDescriptor: channel, queue: .main)
var started = false
reader.setEventHandler {
    var command: UInt8 = 0
    guard read(channel, &command, 1) == 1, command == 1, !started else { exit(0) }
    started = true
    monitor()
}
reader.resume()
sendLine("ready")
CFRunLoopRun()
