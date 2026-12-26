/**
 * CloneAIDocumentTool — native text extraction for attachments.
 *
 * The Node runtime handles text documents, PDF text layers and .docx itself.
 * This helper covers the cases that need macOS frameworks:
 *
 *   ocr-pdf  render each page and recognize text with Vision (image-only PDFs)
 *   ocr-image recognize text in one PNG/JPEG/HEIC/WebP image with Vision
 *   doc      read a legacy Word 97 file with AppKit
 *
 * The file bytes arrive on stdin and the text leaves on stdout, so the Node side
 * never writes the owner's document to a temporary path. The helper is compiled
 * into Clone AI.app by scripts/build-macos-app.mjs.
 *
 * CloneAIDocumentTool —— 附件的原生文本提取。
 *
 * 文本文件、PDF 文本层与 .docx 由 Node 运行时处理；本助手只覆盖需要 macOS 框架的以下几种情况：
 *
 *   ocr-pdf  渲染每页并用 Vision 识别（纯图片 PDF）
 *   ocr-image 用 Vision 识别单张 PNG/JPEG/HEIC/WebP 图片
 *   doc      用 AppKit 读取旧式 Word 97 文件
 *
 * 文件字节从 stdin 进入、文本从 stdout 离开，Node 侧因此从不把所有者文档写到临时路径。
 * 助手由 scripts/build-macos-app.mjs 编译进 Clone AI.app。
 */
import AppKit
import Foundation
import PDFKit
import Vision

enum ToolError: Error, LocalizedError {
    case message(String)

    var errorDescription: String? {
        switch self {
        case .message(let value): return value
        }
    }
}

struct TextItem {
    let text: String
    let box: CGRect
}

let mode = CommandLine.arguments.dropFirst().first ?? ""
let input = FileHandle.standardInput.readDataToEndOfFile()

do {
    let text: String
    switch mode {
    case "ocr-pdf":
        text = try ocrPDF(input)
    case "ocr-image":
        text = try ocrImage(input)
    case "doc":
        text = try readLegacyDoc(input)
    default:
        throw ToolError.message("expected mode 'ocr-pdf', 'ocr-image' or 'doc'")
    }
    FileHandle.standardOutput.write(text.data(using: .utf8) ?? Data())
} catch {
    let message = "\(error.localizedDescription)\n"
    FileHandle.standardError.write(message.data(using: .utf8) ?? Data())
    exit(1)
}

func readLegacyDoc(_ data: Data) throws -> String {
    do {
        let attributed = try NSAttributedString(
            data: data,
            options: [.documentType: NSAttributedString.DocumentType.docFormat],
            documentAttributes: nil
        )
        return attributed.string
    } catch {
        throw ToolError.message("the legacy .doc could not be read")
    }
}

func ocrPDF(_ data: Data) throws -> String {
    guard let document = PDFDocument(data: data) else {
        throw ToolError.message("the PDF could not be opened for OCR")
    }
    let pageLimit = min(document.pageCount, 20)
    var pages: [String] = []
    for index in 0..<pageLimit {
        guard let page = document.page(at: index) else { continue }
        let text = ocrPage(page).trimmingCharacters(in: .whitespacesAndNewlines)
        if !text.isEmpty { pages.append("[Page \(index + 1)]\n\(text)") }
    }
    var result = pages.joined(separator: "\n\n")
    if document.pageCount > pageLimit {
        result += (result.isEmpty ? "" : "\n\n") + "[… OCR stopped after \(pageLimit) pages …]"
    }
    return result
}

func ocrPage(_ page: PDFPage) -> String {
    let bounds = page.bounds(for: .mediaBox)
    guard bounds.width > 0, bounds.height > 0 else { return "" }
    let width: CGFloat = 2000
    let size = NSSize(width: width, height: max(1, width * bounds.height / bounds.width))
    let image = page.thumbnail(of: size, for: .mediaBox)
    var rect = CGRect(origin: .zero, size: image.size)
    guard let cgImage = image.cgImage(forProposedRect: &rect, context: nil, hints: nil) else { return "" }
    return ocrCGImage(cgImage)
}

func ocrImage(_ data: Data) throws -> String {
    guard let image = NSImage(data: data) else {
        throw ToolError.message("the image could not be opened for OCR")
    }
    var rect = CGRect(origin: .zero, size: image.size)
    guard let cgImage = image.cgImage(forProposedRect: &rect, context: nil, hints: nil) else {
        throw ToolError.message("the image could not be decoded for OCR")
    }
    return ocrCGImage(cgImage)
}

func ocrCGImage(_ cgImage: CGImage) -> String {
    // A full-page request loses tiny text on sparse scans; horizontal bands give
    // Vision a readable scale, and overlapping bands keep a line near a boundary
    // intact. Each line is assigned to exactly one band by its vertical center.
    // 整页请求会在稀疏扫描件上丢失小字；横向条带给 Vision 可读的尺度，重叠条带避免边界处
    // 把一行切断，并按行的垂直中心把每行只归属到一个条带。
    let bandHeight = 1024
    let overlap = 256
    let step = bandHeight - overlap
    var lines: [(text: String, centerY: CGFloat)] = []
    var top = 0
    var bandIndex = 0
    while top < cgImage.height {
        let height = min(bandHeight, cgImage.height - top)
        let isLast = top + height >= cgImage.height
        let coreStart = bandIndex == 0 ? CGFloat(top) : CGFloat(top) + CGFloat(overlap) / 2
        let coreEnd = isLast ? CGFloat(cgImage.height) : CGFloat(top) + CGFloat(bandHeight) - CGFloat(overlap) / 2
        if let band = cgImage.cropping(to: CGRect(x: 0, y: top, width: cgImage.width, height: height)) {
            for line in recognizeLines(band, bandTop: CGFloat(top), bandHeight: CGFloat(height)) {
                if line.centerY >= coreStart && line.centerY < coreEnd {
                    lines.append(line)
                }
            }
        }
        if isLast { break }
        top += step
        bandIndex += 1
    }
    return lines
        .sorted { $0.centerY < $1.centerY }
        .map(\.text)
        .joined(separator: "\n")
}

func recognizeLines(_ image: CGImage, bandTop: CGFloat, bandHeight: CGFloat) -> [(text: String, centerY: CGFloat)] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    request.automaticallyDetectsLanguage = true
    let handler = VNImageRequestHandler(cgImage: image, options: [:])
    do {
        try handler.perform([request])
    } catch {
        return []
    }
    let items = (request.results ?? []).compactMap { observation -> TextItem? in
        guard let candidate = observation.topCandidates(1).first else { return nil }
        return TextItem(text: candidate.string, box: observation.boundingBox)
    }
    var rows: [[TextItem]] = []
    for item in items.sorted(by: { $0.box.maxY > $1.box.maxY }) {
        if let last = rows.indices.last, let anchor = rows[last].first, abs(anchor.box.midY - item.box.midY) <= 0.008 {
            rows[last].append(item)
        } else {
            rows.append([item])
        }
    }
    return rows.compactMap { row in
        let sorted = row.sorted { $0.box.minX < $1.box.minX }
        let text = sorted.map(\.text).joined(separator: " ")
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return nil }
        let averageMidY = sorted.map { ($0.box.minY + $0.box.maxY) / 2 }.reduce(0, +) / CGFloat(max(1, sorted.count))
        let centerY = bandTop + (1 - averageMidY) * bandHeight
        return (text: text, centerY: centerY)
    }
}
