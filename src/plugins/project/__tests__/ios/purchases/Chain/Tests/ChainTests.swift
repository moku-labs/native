import StoreKitTest
import WebKit
import XCTest

/// The whole way: a call of the page, Rust, the Swift plugin, StoreKit's local store, and the
/// purchase event back to the page. Runs inside the generated app and knows only its web view.
@MainActor
final class ChainTests: XCTestCase {
  private var session: SKTestSession!
  private var page: WKWebView!

  override func setUp() async throws {
    session = try SKTestSession(configurationFileNamed: "Products")
    session.resetToDefaultState()
    session.disableDialogs = true
    session.clearTransactions()
    try await Task.sleep(nanoseconds: 1_000_000_000)

    page = try await webView()
    _ = try await run(
      """
      // Both tests share the page: one listener, or each event would count twice.
      if (!globalThis.events) {
        globalThis.addEventListener("moku-native:purchase", event => events.push(event.detail));
      }
      globalThis.events = [];
      """)
  }

  override func tearDown() async throws {
    session.clearTransactions()
  }

  // Bug: any link of the chain is missing or renames something, and the shop does nothing.
  func testThePageBuysAndFinishes() async throws {
    let products = try await run(
      "return await shop.products(['crystals.100', 'unknown'])") as? [[String: Any]]
    XCTAssertEqual(products?.count, 1)
    XCTAssertEqual(products?.first?["id"] as? String, "crystals.100")
    XCTAssertEqual(products?.first?["displayPrice"] as? String, "$1.99")

    let answer = try await run("return await shop.buy('crystals.100', 'consumable')") as? String
    XCTAssertEqual(answer, "purchased")

    let events = try await events(1)
    XCTAssertEqual(events.first?["store"], "crystals.100")
    let id = try XCTUnwrap(events.first?["transactionId"])

    let record = try await onlyRecord()
    XCTAssertEqual(record["store"] as? String, "crystals.100")
    XCTAssertEqual(record["state"] as? String, "purchased")
    XCTAssertEqual(record["source"] as? String, "store")
    XCTAssertEqual(record["transactionId"] as? String, id)
    let since = try XCTUnwrap(record["since"] as? Double)
    XCTAssertEqual(since, Date().timeIntervalSince1970 * 1000, accuracy: 60_000)

    _ = try await run("await shop.finish(id, 'consumable')", ["id": id])
    let left = try await run("return (await shop.records()).length") as? Int
    XCTAssertEqual(left, 0)
  }

  // Bug: a waiting purchase reaches the page without the key transactionId, and the engine drops
  // the record; or the approval, which no page call asked for, never becomes an event.
  func testThePageSeesAWaitingPurchaseAndItsApproval() async throws {
    session.askToBuyEnabled = true
    let answer = try await run("return await shop.buy('crystals.500', 'consumable')") as? String
    XCTAssertEqual(answer, "pending")

    let record = try await onlyRecord()
    XCTAssertEqual(record["state"] as? String, "pending")
    XCTAssertEqual(record["source"] as? String, "journal")
    XCTAssertTrue(record["transactionId"] is NSNull)

    let request = try XCTUnwrap(session.allTransactions().first)
    try session.approveAskToBuyTransaction(identifier: request.identifier)
    let events = try await events(1)
    XCTAssertEqual(events.first?["store"], "crystals.500")
    _ = try await run("await shop.finish(events[0].transactionId, 'consumable')")
  }

  private func onlyRecord() async throws -> [String: Any] {
    let records = try await run("return await shop.records()") as? [[String: Any]]
    XCTAssertEqual(records?.count, 1)
    return try XCTUnwrap(records?.first)
  }

  /// The purchase events the page got, once there are as many as expected, and no more follow.
  private func events(_ count: Int) async throws -> [[String: String]] {
    for _ in 0..<50 {
      if try await run("return events.length") as? Int == count { break }
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    try await Task.sleep(nanoseconds: 500_000_000)
    let events = try await run("return events") as? [[String: String]] ?? []
    XCTAssertEqual(events.count, count)
    return events
  }

  /// Runs JavaScript in the page, where `shop` is the purchases member of the page contract.
  private func run(_ script: String, _ arguments: [String: Any] = [:]) async throws -> Any? {
    try await page.callAsyncJavaScript(
      "const shop = globalThis.__MOKU_NATIVE__.purchases;\n" + script,
      arguments: arguments, in: nil, contentWorld: .page)
  }

  /// The web view of the app, once its page is loaded.
  private func webView() async throws -> WKWebView {
    func find(_ view: UIView) -> WKWebView? {
      view as? WKWebView ?? view.subviews.lazy.compactMap(find).first
    }
    for _ in 0..<100 {
      let windows = UIApplication.shared.connectedScenes
        .compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
      if let found = windows.lazy.compactMap(find).first, found.url != nil, !found.isLoading {
        return found
      }
      try await Task.sleep(nanoseconds: 100_000_000)
    }
    return try XCTUnwrap(nil, "the app shows no page")
  }
}
