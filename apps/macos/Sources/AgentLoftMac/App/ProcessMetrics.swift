import Darwin
import Foundation

struct AppResourceMetrics: Sendable {
    let residentMemoryMB: Double
    let threadCount: Int
    let sqliteCacheBytes: Int64
    let stagingBytes: Int64

    static func sample(dbURL: URL?, stagingURL: URL?) -> AppResourceMetrics {
        let rssMB = currentResidentMemoryMB()
        let threads = currentThreadCount()
        let dbSize = fileSize(at: dbURL)
        let stagingSize = directorySize(at: stagingURL)
        return AppResourceMetrics(
            residentMemoryMB: rssMB,
            threadCount: threads,
            sqliteCacheBytes: dbSize,
            stagingBytes: stagingSize
        )
    }

    private static func currentResidentMemoryMB() -> Double {
        var info = mach_task_basic_info()
        var count = mach_msg_type_number_t(MemoryLayout<mach_task_basic_info>.size) / 4
        let kerr: kern_return_t = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: 1) {
                task_info(mach_task_self_, task_flavor_t(MACH_TASK_BASIC_INFO), $0, &count)
            }
        }
        guard kerr == KERN_SUCCESS else { return 0 }
        return Double(info.resident_size) / (1024.0 * 1024.0)
    }

    private static func currentThreadCount() -> Int {
        var list: thread_act_array_t?
        var count: mach_msg_type_number_t = 0
        guard task_threads(mach_task_self_, &list, &count) == KERN_SUCCESS else { return 0 }
        if let list {
            let size = vm_size_t(Int(count) * MemoryLayout<thread_t>.stride)
            vm_deallocate(mach_task_self_, vm_address_t(bitPattern: list), size)
        }
        return Int(count)
    }

    private static func fileSize(at url: URL?) -> Int64 {
        guard let url else { return 0 }
        var total: Int64 = 0
        for suffix in ["", "-wal", "-shm"] {
            let candidate = URL(fileURLWithPath: url.path + suffix)
            if let attrs = try? FileManager.default.attributesOfItem(atPath: candidate.path),
               let size = attrs[.size] as? NSNumber {
                total += size.int64Value
            }
        }
        return total
    }

    private static func directorySize(at url: URL?) -> Int64 {
        guard let url,
              let enumerator = FileManager.default.enumerator(at: url, includingPropertiesForKeys: [.fileSizeKey]) else {
            return 0
        }
        var total: Int64 = 0
        for case let fileURL as URL in enumerator {
            if let values = try? fileURL.resourceValues(forKeys: [.fileSizeKey]),
               let size = values.fileSize {
                total += Int64(size)
            }
        }
        return total
    }
}
