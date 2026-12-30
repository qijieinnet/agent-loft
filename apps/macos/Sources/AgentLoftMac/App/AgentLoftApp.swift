import AppKit
import LoftKit
import SwiftUI

/// CommandLineTools-compatible DynamicProperty wrapper delegating directly to `SwiftUI.State<Value>`
/// (avoids macOS 27 SDK's Xcode-only `SwiftUIMacros` plugin while preserving identical SwiftUI state semantics).
@propertyWrapper
struct ViewState<Value>: DynamicProperty {
    private var storage: SwiftUI.State<Value>

    init(wrappedValue: Value) {
        self.storage = SwiftUI.State(initialValue: wrappedValue)
    }

    var wrappedValue: Value {
        get { storage.wrappedValue }
        nonmutating set { storage.wrappedValue = newValue }
    }

    var projectedValue: Binding<Value> {
        storage.projectedValue
    }
}

@main
struct AgentLoftApp: App {
    @ViewState private var fleet = FleetStore()

    var body: some Scene {
        WindowGroup("Agent Loft") {
            MainShellView(fleet: fleet)
                .frame(minWidth: 960, minHeight: 620)
                .task {
                    await fleet.bootstrapIfNeeded()
                }
        }
        .windowStyle(.hiddenTitleBar)
        .windowToolbarStyle(.unified(showsTitle: false))
        .commands {
            CommandGroup(after: .newItem) {
                Button("添加服务器…") {
                    fleet.showAddServerSheet = true
                }
                .keyboardShortcut("k", modifiers: [.command, .shift])

                Button("重新选路与同步") {
                    Task { await fleet.reconnectAll() }
                }
                .keyboardShortcut("r", modifiers: [.command, .shift])
            }
        }

        Settings {
            SettingsView(fleet: fleet)
        }

        MenuBarExtra {
            MenuBarView(fleet: fleet)
        } label: {
            Label {
                Text("Agent Loft")
            } icon: {
                Image(systemName: fleet.menuBarSymbolName)
                    .symbolRenderingMode(.hierarchical)
            }
        }
        .menuBarExtraStyle(.window)
    }
}
