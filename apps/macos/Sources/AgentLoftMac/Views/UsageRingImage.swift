import AppKit

/// Original desktop/src/tray-raster.js glyphs, cropped to their visible bounds.
/// AppKit decodes the paths once. A single monochrome image fits MenuBarExtra's label.
@MainActor
enum UsageRingImage {
    static let marks: [String: NSImage] = [
        "claude": #"<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 640 640"><path fill-rule="evenodd" d="M173 2C168 3 167 4 158 17C146 32 146 32 151 52C155 66 155 66 164 81C188 118 252 233 250 235C248 238 246 237 241 233C238 230 221 218 203 204C185 191 156 169 138 156C94 122 96 123 92 122C90 122 84 121 77 120L66 120 58 129L49 139 51 152C52 159 53 165 53 165C53 168 65 179 74 186C80 190 92 199 101 205C110 211 129 225 144 235C185 262 247 304 252 307C254 310 255 311 254 312C253 315 246 315 212 311C196 309 170 307 153 306C114 304 35 298 24 297L14 296 8 301C2 305 1 305 1 310C0 314 0 314 7 323L14 333 21 334C31 337 103 341 170 342C230 344 251 345 252 347C253 347 253 349 253 351C252 355 251 355 190 390C136 420 124 427 102 442C68 465 69 464 68 477L67 486 74 493C79 498 81 499 83 498C84 498 91 497 98 496L110 495 194 440C240 410 279 386 280 385C281 385 281 386 281 387C281 389 277 394 269 404C262 411 248 429 238 442C227 456 204 486 186 509C143 564 143 563 143 574L142 583 152 588L161 593 167 590C172 588 174 586 196 563C220 536 230 524 295 435C308 416 315 408 316 408C318 408 318 408 316 417C315 421 312 436 310 450C306 475 295 533 284 584L279 608 283 618C287 628 287 628 296 634L304 640 313 636C321 633 323 632 327 628L331 623 340 526C348 445 349 429 351 428C353 427 353 426 369 454C395 498 454 586 459 588C461 588 465 589 469 590C476 591 476 591 484 588C492 586 492 585 494 581L496 576 495 562L493 547 456 492C436 461 419 435 419 434C419 433 420 432 421 432C423 432 460 463 486 486C501 499 553 538 557 539C563 541 564 540 569 534L573 528 571 520C570 514 569 512 566 509C556 500 502 450 478 429C447 401 420 374 420 372C420 370 424 371 443 375C453 378 493 388 533 397L606 414 622 406L638 398 639 392L640 385 634 377C628 369 626 367 617 361L606 354 574 351C553 350 528 349 502 348C464 347 425 344 423 342C422 341 419 342 472 329C496 323 531 316 549 312C568 308 594 302 606 299L629 294 633 283C638 273 638 272 637 267L636 262 625 257L613 251 591 255C548 262 523 267 486 275C439 285 443 284 441 283C440 281 441 278 450 263C463 241 486 209 540 142C547 133 547 132 551 118C553 110 555 103 555 102C555 101 551 94 545 86L536 72 521 72L507 72 499 79C480 94 436 145 396 199C381 219 375 226 371 226C370 226 369 225 369 225C369 223 376 184 386 133C390 114 395 83 398 66L403 35 396 26C390 18 389 17 383 13C379 12 375 10 375 10C374 10 369 13 364 16L354 23 349 35C343 49 344 45 339 105C337 125 335 152 333 167C331 181 329 202 329 212C326 245 326 244 324 244C322 244 321 241 317 229C313 216 311 211 286 162C261 113 248 87 226 35C212 4 212 4 181 1C179 0 175 1 173 2Z"/></svg>"#,
        "codex": #"<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="178 178 360 360"><path fill-rule="nonzero" d="M508.749 317.399C516.777 287.314 508.991 253.884 485.389 230.282C461.788 206.681 428.36 198.895 398.273 206.923C376.231 184.928 343.39 174.956 311.148 183.596C278.906 192.234 255.45 217.292 247.36 247.361C217.291 255.451 192.233 278.91 183.595 311.149C174.957 343.391 184.927 376.232 206.924 398.274C198.896 428.359 206.683 461.789 230.284 485.391C253.885 508.992 287.313 516.779 317.401 508.75C339.442 530.745 372.286 540.717 404.525 532.079C436.767 523.441 460.223 498.384 468.313 468.315C498.383 460.224 523.44 436.766 532.078 404.526C540.716 372.285 530.747 339.443 508.749 317.402V317.399ZM470.899 244.776C486.892 260.77 493.488 282.601 490.687 303.412L415.577 260.046C412.411 258.218 408.509 258.218 405.345 260.046L317.401 310.82V277.526C317.401 275.191 318.652 273.005 320.676 271.837L387.644 233.174C414.178 218.353 448.346 222.223 470.901 244.776H470.899ZM357.837 311.144L398.275 334.491V381.185L357.837 404.532L317.398 381.185V334.491L357.837 311.144ZM264.776 269.693C265.207 239.305 285.644 211.649 316.453 203.393C338.3 197.54 360.505 202.744 377.127 215.573L302.014 258.937C298.848 260.764 296.898 264.144 296.898 267.798V369.346L268.065 352.699C266.043 351.531 264.776 349.353 264.776 347.017V269.691V269.693ZM203.391 316.454C209.244 294.608 224.854 277.978 244.276 269.999V356.73C244.276 360.384 246.226 363.763 249.392 365.591L337.337 416.365L308.503 433.013C306.481 434.181 303.961 434.188 301.939 433.02L234.971 394.357C208.868 378.789 195.138 347.261 203.391 316.454ZM244.775 470.9C228.781 454.906 222.186 433.075 224.986 412.264L300.096 455.63C303.263 457.457 307.164 457.457 310.328 455.63L398.273 404.856V438.149C398.273 440.485 397.022 442.671 394.997 443.839L328.029 482.502C301.495 497.322 267.327 493.452 244.772 470.9H244.775ZM450.897 445.982C450.466 476.371 430.029 504.027 399.22 512.283C377.373 518.136 355.168 512.932 338.547 500.102L413.659 456.738C416.826 454.911 418.775 451.532 418.775 447.877V346.329L447.609 362.977C449.631 364.145 450.897 366.323 450.897 368.659V445.985V445.982ZM512.282 399.221C506.429 421.068 490.819 437.697 471.397 445.676V358.946C471.397 355.292 469.448 351.912 466.281 350.085L378.336 299.311L407.17 282.663C409.192 281.495 411.712 281.487 413.734 282.655L480.702 321.318C506.805 336.887 520.536 368.415 512.282 399.221Z"/></svg>"#,
        "agy": #"<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="20 20 140 140"><path fill-rule="nonzero" d="M144.248 149.062C151.748 154.688 162.998 150.938 152.685 140.625C121.748 110.625 128.31 28.125 89.8727 28.125C51.4352 28.125 57.9977 110.625 27.0602 140.625C15.8102 151.875 27.9977 154.688 35.4977 149.062C64.5602 129.375 62.6852 94.6875 89.8727 94.6875C117.06 94.6875 115.185 129.375 144.248 149.062Z"/></svg>"#,
        "cpu": #"<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 10 10"><path fill-rule="evenodd" d="M1.5 1.5h7v7h-7Z M3 3h4v4H3Z M4 4h2v2H4Z M2.5 0h1v1.5h-1Z M2.5 8.5h1V10h-1Z M0 2.5h1.5v1H0Z M8.5 2.5H10v1H8.5Z M4.5 0h1v1.5h-1Z M4.5 8.5h1V10h-1Z M0 4.5h1.5v1H0Z M8.5 4.5H10v1H8.5Z M6.5 0h1v1.5h-1Z M6.5 8.5h1V10h-1Z M0 6.5h1.5v1H0Z M8.5 6.5H10v1H8.5Z"/></svg>"#,
        "mem": #"<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 10 10"><path fill-rule="evenodd" d="M0 2H10V7.5H0Z M1 3h2v3H1Z M4 3h2v3H4Z M7 3h2v3H7Z M1 7.5h1v1h-1Z M2.5 7.5h1v1h-1Z M4 7.5h1v1h-1Z M6.5 7.5h1v1h-1Z M8 7.5h1v1h-1Z"/></svg>"#,
        "disk": #"<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 10 10"><path fill-rule="evenodd" d="M0 5L2 1H8L10 5Z M0 6H10V9H0Z M6.5 7h2v1h-2Z"/></svg>"#,
        "load": #"<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 10 10"><path fill="none" stroke="black" stroke-width="1.4" d="M0 5h2l1-3 2 6 2-5 1 2h2"/></svg>"#,
        "process": #"<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 10 10"><path d="M1 1h8v2H1zM1 4h6v2H1zM1 7h4v2H1z"/></svg>"#,
    ].compactMapValues { NSImage(data: Data($0.utf8)) }

    static func image(_ rings: [UsageRing], alert: Bool = false, waiting: Bool = false) -> NSImage {
        let size: CGFloat = 18
        let gap: CGFloat = 5
        let split = rings.contains(where: \.isMetric) && rings.contains(where: { !$0.isMetric })
        let width = CGFloat(rings.count) * (size + gap) - gap + (split ? 8 : 0) + (alert ? 20 : 0)
        let image = NSImage(size: NSSize(width: max(size, width), height: 22), flipped: true) { _ in
            var x: CGFloat = 0
            if alert {
                NSImage(systemSymbolName: "bell.badge.fill", accessibilityDescription: nil)?
                    .draw(in: NSRect(x: 0, y: 3, width: 16, height: 16), from: .zero,
                          operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
                x += 20
            }
            for (index, ring) in rings.enumerated() {
                if index > 0, ring.isMetric, !rings[index - 1].isMetric {
                    NSColor.black.withAlphaComponent(0.28).setFill()
                    NSRect(x: x + 1, y: 5, width: 1, height: 12).fill()
                    x += 8
                }
                draw(ring, center: NSPoint(x: x + size / 2, y: 11), waiting: waiting)
                x += size + gap
            }
            return true
        }
        image.isTemplate = true
        return image
    }

    private static func draw(_ ring: UsageRing, center: NSPoint, waiting: Bool) {
        func arc(_ start: CGFloat, _ span: CGFloat, _ percent: Int) {
            func stroke(_ fraction: CGFloat, _ opacity: CGFloat) {
                let path = NSBezierPath()
                path.lineWidth = 2
                path.lineCapStyle = .butt
                path.appendArc(withCenter: center, radius: 8, startAngle: start,
                               endAngle: start + span * fraction, clockwise: span < 0)
                NSColor.black.withAlphaComponent(opacity).setStroke()
                path.stroke()
            }
            stroke(1, 0.30)
            if !waiting && percent > 0 { stroke(CGFloat(percent) / 100, 1) }
        }
        if let bottom = ring.second {
            // Two ~14° gaps, with a 40:60 split for the short and long windows.
            arc(-156.4, 132.8, ring.first.percent)
            arc(189.6, -199.2, bottom.percent)
        } else {
            arc(-90, 360, ring.first.percent)
        }
        if let mark = marks[ring.mark] {
            mark.draw(in: NSRect(x: center.x - 5, y: center.y - 5, width: 10, height: 10),
                      from: .zero, operation: .sourceOver, fraction: 1, respectFlipped: true, hints: nil)
        } else {
            let text = String(ring.title.prefix(1)).uppercased() as NSString
            let attributes: [NSAttributedString.Key: Any] = [
                .font: NSFont.systemFont(ofSize: 9, weight: .bold), .foregroundColor: NSColor.black
            ]
            let size = text.size(withAttributes: attributes)
            text.draw(at: NSPoint(x: center.x - size.width / 2, y: center.y - size.height / 2),
                      withAttributes: attributes)
        }
    }
}
