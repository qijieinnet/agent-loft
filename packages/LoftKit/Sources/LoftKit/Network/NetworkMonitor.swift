import Foundation
import Network

public enum NetworkInterfaceKind: String, Sendable, Equatable {
    case wifi
    case wired
    case cellular
    case loopback
    case other
    case none
}

public struct NetworkSnapshot: Sendable, Equatable {
    public let isSatisfied: Bool
    public let interfaceKind: NetworkInterfaceKind
    public let isExpensive: Bool
    public let isConstrained: Bool
    public let generation: UInt64

    public init(
        isSatisfied: Bool,
        interfaceKind: NetworkInterfaceKind,
        isExpensive: Bool = false,
        isConstrained: Bool = false,
        generation: UInt64 = 0
    ) {
        self.isSatisfied = isSatisfied
        self.interfaceKind = interfaceKind
        self.isExpensive = isExpensive
        self.isConstrained = isConstrained
        self.generation = generation
    }
}

public final class NetworkPathObserver: @unchecked Sendable {
    private struct PathSignature: Equatable {
        let isSatisfied: Bool
        let interfaceKind: NetworkInterfaceKind
        let isExpensive: Bool
        let isConstrained: Bool
        let interfaceNames: [String]
        let gateways: [String]
    }

    private let monitor = NWPathMonitor()
    private let queue = DispatchQueue(label: "com.qijieinnet.agentloft.netmonitor")
    private let lock = NSLock()
    private var generation: UInt64 = 0
    private var continuations: [UUID: AsyncStream<NetworkSnapshot>.Continuation] = [:]
    private var started = false
    private var lastSignature: PathSignature? = nil
    private var current = NetworkSnapshot(isSatisfied: true, interfaceKind: .other)

    public init() {}

    deinit {
        monitor.cancel()
    }

    public func start() {
        let shouldStart = lock.withLock { () -> Bool in
            guard !started else { return false }
            started = true
            return true
        }
        guard shouldStart else { return }

        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            let kind: NetworkInterfaceKind
            if path.status != .satisfied {
                kind = .none
            } else if path.usesInterfaceType(.wiredEthernet) {
                kind = .wired
            } else if path.usesInterfaceType(.wifi) {
                kind = .wifi
            } else if path.usesInterfaceType(.cellular) {
                kind = .cellular
            } else if path.usesInterfaceType(.loopback) {
                kind = .loopback
            } else {
                kind = .other
            }

            let signature = PathSignature(
                isSatisfied: path.status == .satisfied,
                interfaceKind: kind,
                isExpensive: path.isExpensive,
                isConstrained: path.isConstrained,
                interfaceNames: path.availableInterfaces.map(\.name).sorted(),
                gateways: path.gateways.map(\.debugDescription).sorted()
            )

            let snapshot = self.lock.withLock { () -> NetworkSnapshot? in
                // Suppress redundant macOS NWPathMonitor ticks when effective connectivity,
                // active interfaces, and default gateways did not change.
                if self.lastSignature == signature {
                    return nil
                }
                self.lastSignature = signature
                self.generation &+= 1
                let next = NetworkSnapshot(
                    isSatisfied: signature.isSatisfied,
                    interfaceKind: signature.interfaceKind,
                    isExpensive: signature.isExpensive,
                    isConstrained: signature.isConstrained,
                    generation: self.generation
                )
                self.current = next
                return next
            }
            guard let snapshot else { return }
            let targets = self.lock.withLock { Array(self.continuations.values) }
            for continuation in targets {
                continuation.yield(snapshot)
            }
        }
        monitor.start(queue: queue)
    }

    public func updates() -> AsyncStream<NetworkSnapshot> {
        start()
        let id = UUID()
        return AsyncStream { continuation in
            let initial = lock.withLock { () -> NetworkSnapshot in
                continuations[id] = continuation
                return current
            }
            continuation.yield(initial)
            continuation.onTermination = { [weak self] _ in
                self?.lock.withLock {
                    _ = self?.continuations.removeValue(forKey: id)
                }
            }
        }
    }
}
