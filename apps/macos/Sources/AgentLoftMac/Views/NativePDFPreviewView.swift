import PDFKit
import SwiftUI

/// Pure native Apple PDFKit viewer (zero WebView / zero browser engine).
struct NativePDFViewRepresentable: NSViewRepresentable {
    let data: Data

    func makeNSView(context: Context) -> PDFView {
        let view = PDFView()
        view.autoScales = true
        view.displayMode = .singlePageContinuous
        view.displaysPageBreaks = true
        view.document = PDFDocument(data: data)
        return view
    }

    func updateNSView(_ nsView: PDFView, context: Context) {
        if nsView.document == nil {
            nsView.document = PDFDocument(data: data)
        }
    }
}

struct NativePDFPreviewSheet: View {
    @Environment(\.dismiss) private var dismiss
    let title: String
    let data: Data

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Label(title, systemImage: "doc.richtext")
                    .font(.headline)
                    .lineLimit(1)
                Spacer()
                Button("关闭") { dismiss() }
                    .keyboardShortcut(.cancelAction)
            }
            .padding(12)
            Divider()
            NativePDFViewRepresentable(data: data)
        }
        .frame(minWidth: 740, minHeight: 580)
    }
}
