import AppKit

/// NSPanel (non-activating) so it can appear over other apps' full-screen Spaces
/// without macOS switching Spaces to "activate" this accessory app.
class MainWindow: NSPanel {

    init() {
        super.init(
            contentRect: NSRect(x: 0, y: 0, width: 650, height: 700),
            styleMask: [.borderless, .resizable, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )

        // Window appearance — transparent so CSS border-radius shows through
        isOpaque = false
        backgroundColor = .clear
        hasShadow = true
        isMovableByWindowBackground = false

        // Size constraints (fixed width, variable height)
        minSize = NSSize(width: 300, height: 400)
        maxSize = NSSize(width: NSScreen.main?.frame.width ?? 1800, height: NSScreen.main?.frame.height ?? 1200)

        // Floating behavior
        level = .floating
        hidesOnDeactivate = false
        isFloatingPanel = true
        becomesKeyOnlyIfNeeded = false

        // Visible on every Space, including other apps' full-screen Spaces
        collectionBehavior = [
            .canJoinAllSpaces,
            .fullScreenAuxiliary
        ]

        // Center on screen initially
        center()
    }

    // Allow the window to become key (receive keyboard input)
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }

    // Window dragging is handled via JS bridge → WebViewController
}
