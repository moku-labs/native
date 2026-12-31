import StoreKit
import StoreKitTest
import XCTest

@testable import Host

/// Stands in for the game's page: what was pushed to it, and whether it takes pushes at all.
@MainActor
final class Page {
  struct Push: Equatable {
    let store: String
    let transactionId: String
  }

  var isReady = true
  private(set) var pushes: [Push] = []

  func take(_ store: String, _ transactionId: String) -> Bool {
    guard isReady else { return false }
    pushes.append(Push(store: store, transactionId: transactionId))
    return true
  }
}

/// PurchasesStore against Apple's local StoreKit server. Each test names the bug it catches.
@MainActor
final class PurchasesStoreTests: XCTestCase {
  private var session: SKTestSession!
  private var page: Page!
  private var journalFile: URL!

  override func setUp() async throws {
    session = try SKTestSession(configurationFileNamed: "Products")
    session.resetToDefaultState()
    session.disableDialogs = true
    session.clearTransactions()
    // The clearing reaches StoreKit's cache late and would take the test's first purchase along.
    try await Task.sleep(nanoseconds: 1_000_000_000)
    page = Page()
    journalFile = FileManager.default.temporaryDirectory
      .appendingPathComponent("\(UUID().uuidString)/waiting.json")
  }

  override func tearDown() async throws {
    session.clearTransactions()
  }

  private func makeStore(
    buyLimit: TimeInterval = 30,
    confirm: PurchasesStore.Confirm? = nil
  ) -> PurchasesStore {
    let deliver: PurchasesStore.Deliver = { [page] in page!.take($0, $1) }
    // Read from the file every time, as after a restart of the app.
    let journal = PurchasesJournal(file: journalFile)
    guard let confirm else {
      return PurchasesStore(buyLimit: buyLimit, journal: journal, deliver: deliver)
    }
    return PurchasesStore(
      buyLimit: buyLimit, journal: journal, confirm: confirm, deliver: deliver)
  }

  /// Pays for a product past every PurchasesStore, as if in an earlier run of the app.
  private func buyWithoutTelling(_ id: String) async throws -> Transaction {
    let product = try await Product.products(for: [id]).first
    guard
      case .success(.verified(let paid)) = try await PurchasesStore.confirmInScene(
        try XCTUnwrap(product))
    else { throw StoreKitError.unknown }
    return paid
  }

  /// Waits until the page got that many pushes, then long enough to see one too many.
  private func expectPushes(_ count: Int, line: UInt = #line) async throws {
    for _ in 0..<50 where page.pushes.count < count { try await Task.sleep(nanoseconds: 100_000_000) }
    try await Task.sleep(nanoseconds: 700_000_000)
    XCTAssertEqual(page.pushes.count, count, "pushes", line: line)
  }

  // Bug: a price lands on another product's button, or an unknown id breaks the whole shop.
  func testProductsKeepTheAskedOrderAndLeaveOutAnUnknownId() async throws {
    let offers = try await makeStore().products(["crystals.500", "no.such.id", "crystals.100"])

    XCTAssertEqual(offers.map(\.id), ["crystals.500", "crystals.100"])
    XCTAssertTrue(offers[0].displayPrice.contains("7"), offers[0].displayPrice)
    XCTAssertTrue(offers[1].displayPrice.contains("1"), offers[1].displayPrice)
  }

  // Bug: the player pays once and the game is told twice, or never.
  func testABuyIsPushedOnceAndStaysInRecordsUntilFinish() async throws {
    let store = makeStore()
    store.start()
    let before = Date().timeIntervalSince1970 * 1000

    let answer = await store.buy("crystals.100")
    XCTAssertEqual(answer, .purchased)
    try await expectPushes(1)

    let paid = await store.records()
    XCTAssertEqual(paid.map(\.store), ["crystals.100"])
    XCTAssertEqual(paid.first?.transactionId, page.pushes.first?.transactionId)
    XCTAssertEqual(paid.first?.since ?? 0, before, accuracy: 60_000)

    await store.finish(try XCTUnwrap(paid.first?.transactionId))
    let left = await store.records()
    XCTAssertEqual(left, [])
    // Apple's side too: StoreKit answers a buy with the old transaction until that one is finished.
    let next = await store.buy("crystals.100")
    XCTAssertEqual(next, .purchased)
    try await expectPushes(2)
    XCTAssertEqual(Set(page.pushes.map(\.transactionId)).count, 2)
  }

  // Bug: finish of one purchase also swallows another one the game has not granted yet, or the
  // first of two purchases vanishes from records (StoreKit's own list loses it, see `held`).
  func testFinishTakesOnlyItsOwnTransaction() async throws {
    let store = makeStore()
    _ = await store.buy("crystals.100")
    _ = await store.buy("crystals.500")
    let paid = await store.records()
    XCTAssertEqual(paid.count, 2)
    let small = try XCTUnwrap(paid.first { $0.store == "crystals.100" })

    await store.finish("999999")
    await store.finish(try XCTUnwrap(small.transactionId))

    let left = await store.records()
    XCTAssertEqual(left.map(\.store), ["crystals.500"])
  }

  // Bug: after a restart the game sees no paid purchase, or cannot finish it.
  func testANewStoreFindsAndFinishesAnEarlierPurchase() async throws {
    _ = await makeStore().buy("crystals.100")
    try await expectPushes(1)

    let later = await makeStore().records()
    XCTAssertEqual(later.map(\.transactionId), page.pushes.map { $0.transactionId })
    await makeStore().finish(try XCTUnwrap(later.first?.transactionId))

    let left = await makeStore().records()
    XCTAssertEqual(left, [])
  }

  // Bug: StoreKit replays the old transaction to a buy that starts while finish still runs, or
  // after a finish that did not hold; the game hears "purchased" and nothing ever arrives.
  func testAFinishedTransactionIsNotSoldAsANewPurchase() async throws {
    var replay: Product.PurchaseResult?
    let store = makeStore { product in
      if let replay { return replay }
      return try await PurchasesStore.confirmInScene(product)
    }
    _ = await store.buy("crystals.100")
    let paid = await store.records()
    let id = try XCTUnwrap(paid.first?.transactionId)

    for await result in Transaction.unfinished { replay = .success(result) }
    XCTAssertNotNil(replay)
    await store.finish(id)

    let replayed = await store.buy("crystals.100")
    XCTAssertEqual(replayed, .failed)
    try await expectPushes(1)
  }

  // Bug: a refunded purchase is still granted, or comes back on every launch.
  func testARefundedPurchaseIsNeitherDeliveredNorKept() async throws {
    let store = makeStore()
    store.start()
    page.isReady = false
    _ = await store.buy("crystals.100")
    let paid = await store.records()
    let id = try XCTUnwrap(paid.first?.transactionId)

    try session.refundTransaction(identifier: try XCTUnwrap(UInt(id)))
    try await Task.sleep(nanoseconds: 1_500_000_000)

    let kept = await store.records()
    XCTAssertEqual(kept, [])
    page.isReady = true
    NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
    try await expectPushes(0)
    for await result in Transaction.unfinished { XCTFail("still listed: \(result)") }
  }

  // Bug: a refund that happened while the app was closed is granted on the next launch.
  func testARefundFromBeforeTheLaunchIsNotDelivered() async throws {
    let paid = try await buyWithoutTelling("crystals.100")
    try session.refundTransaction(identifier: UInt(paid.id))
    // The local store sometimes never lists the refund (5 of 12 full runs): then nothing is proven.
    var isKnown = false
    for _ in 0..<20 where !isKnown {
      try await Task.sleep(nanoseconds: 100_000_000)
      for await result in Transaction.unfinished {
        if result.unsafePayloadValue.revocationDate != nil { isKnown = true }
      }
    }
    try XCTSkipUnless(isKnown, "the local store did not list the refund")

    let store = makeStore()
    store.start()
    let records = await store.records()

    XCTAssertEqual(records, [])
    try await expectPushes(0)
  }

  // Bug: the same false "purchased", when the game finishes the old purchase while buy already runs.
  func testAFinishDuringTheNextBuyIsNotAnsweredAsAPurchase() async throws {
    let paid = try await buyWithoutTelling("crystals.100")
    let store = makeStore { _ in .success(.verified(paid)) }
    let records = await store.records()
    XCTAssertEqual(records.count, 1)

    let buying = Task { await store.buy("crystals.100") }
    for _ in 0..<3 { await Task.yield() }
    await store.finish(String(paid.id))

    let answer = await buying.value
    XCTAssertEqual(answer, .failed)
    try await expectPushes(0)
  }

  // Bug: the player accepts Apple's new terms after the shop said "failed", pays, gets nothing.
  // The local store of iOS 27.0 sends the paid transaction at once, not after the resolution as
  // Apple documents, so when it arrives is not checked here: only that it does, and once.
  func testAnInterruptedPurchaseIsDeliveredOnceItIsResolved() async throws {
    let store = makeStore()
    store.start()
    session.interruptedPurchasesEnabled = true

    let answer = await store.buy("crystals.100")
    XCTAssertEqual(answer, .failed)

    session.interruptedPurchasesEnabled = false
    let stuck = try XCTUnwrap(session.allTransactions().max { $0.identifier < $1.identifier })
    try session.resolveIssueForTransaction(identifier: stuck.identifier)

    try await expectPushes(1)
    let records = await store.records()
    XCTAssertEqual(records.map(\.transactionId), page.pushes.map { $0.transactionId })
  }

  // Bug: a second sheet for a product that is paid and waiting, whose "purchase" brings nothing.
  func testARepeatedBuyGivesTheWaitingPurchaseAndOpensNoSheet() async throws {
    _ = await makeStore().buy("crystals.100")
    try await expectPushes(1)

    var sheets = 0
    let store = makeStore { product in
      sheets += 1
      return try await PurchasesStore.confirmInScene(product)
    }
    let answer = await store.buy("crystals.100")
    XCTAssertEqual(answer, .purchased)
    XCTAssertEqual(sheets, 0)
    try await expectPushes(2)
    XCTAssertEqual(page.pushes.first, page.pushes.last)

    await store.finish(try XCTUnwrap(page.pushes.first?.transactionId))
    let next = await store.buy("crystals.100")
    XCTAssertEqual(next, .purchased)
    XCTAssertEqual(sheets, 1)
    try await expectPushes(3)
    XCTAssertNotEqual(page.pushes.first, page.pushes.last)
  }

  // Bug: the shop forgets after a restart that a parent was asked, or keeps saying "waiting" after
  // the parent paid, or the approved purchase never arrives.
  func testAskToBuyIsRememberedUntilTheParentApproves() async throws {
    session.askToBuyEnabled = true
    let asked = Date().timeIntervalSince1970 * 1000

    let answer = await makeStore().buy("crystals.100")
    XCTAssertEqual(answer, .pending)

    let store = makeStore()
    store.start()
    let waiting = await store.records()
    XCTAssertEqual(waiting.map(\.store), ["crystals.100"])
    XCTAssertEqual(waiting.map(\.transactionId), [nil])
    XCTAssertEqual(waiting.first?.since ?? 0, asked, accuracy: 60_000)
    try await expectPushes(0)

    let request = try XCTUnwrap(session.allTransactions().first)
    try session.approveAskToBuyTransaction(identifier: request.identifier)
    try await expectPushes(1)

    let paid = await store.records()
    XCTAssertEqual(paid.map(\.transactionId), page.pushes.map { $0.transactionId })
    XCTAssertEqual(PurchasesJournal(file: journalFile).waiting, [:])

    // The next request is a new one, whatever was paid before it.
    await store.finish(try XCTUnwrap(paid.first?.transactionId))
    let next = await store.buy("crystals.100")
    XCTAssertEqual(next, .pending)
    XCTAssertEqual(Array(PurchasesJournal(file: journalFile).waiting.keys), ["crystals.100"])
  }

  // Bug: the approval arrives before the answer "pending", and the paid product waits for a day.
  func testAnApprovalFasterThanTheAnswerLeavesNoWaiting() async throws {
    let store = makeStore { [page] product in
      _ = try await PurchasesStore.confirmInScene(product)
      NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
      for _ in 0..<50 where page!.pushes.isEmpty { try await Task.sleep(nanoseconds: 100_000_000) }
      return .pending
    }
    store.start()

    let answer = await store.buy("crystals.100")

    XCTAssertEqual(answer, .pending)
    try await expectPushes(1)
    XCTAssertEqual(PurchasesJournal(file: journalFile).waiting, [:])
  }

  // Bug: any purchase ends the waiting of every product, and the player asks the parent twice.
  func testAPurchaseEndsOnlyItsOwnWaiting() async throws {
    // The waiting comes from the confirm step: the local store of iOS 27.0 lists an unapproved
    // purchase as paid once anything else is bought. It does so for a refused one too, against
    // Apple's documentation, so a refusal is not tested here.
    let store = makeStore { product in
      if product.id == "crystals.100" { return .pending }
      return try await PurchasesStore.confirmInScene(product)
    }
    _ = await store.buy("crystals.100")

    let answer = await store.buy("crystals.500")
    XCTAssertEqual(answer, .purchased)

    let records = await store.records()
    XCTAssertEqual(records.map(\.store), ["crystals.500", "crystals.100"])
    XCTAssertNil(records.last?.transactionId)
  }

  // Bug: a file cut short by a crash breaks the shop for good.
  func testADamagedJournalIsReplaced() async throws {
    try FileManager.default.createDirectory(
      at: journalFile.deletingLastPathComponent(), withIntermediateDirectories: true)
    try Data("{\"crystals".utf8).write(to: journalFile)
    session.askToBuyEnabled = true

    let answer = await makeStore().buy("crystals.100")

    XCTAssertEqual(answer, .pending)
    XCTAssertEqual(Array(PurchasesJournal(file: journalFile).waiting.keys), ["crystals.100"])
  }

  // Bug: closing the sheet shows an error, or an error looks like a closed sheet.
  // StoreKitTest turns a simulated userCancelled into StoreKitError.unknown, so the two ways
  // StoreKit reports a closed sheet come from the confirm step here.
  func testCancelledAndFailedAreToldApart() async throws {
    let closed = await makeStore { _ in .userCancelled }.buy("crystals.100")
    XCTAssertEqual(closed, .cancelled)
    let thrown = await makeStore { _ in throw StoreKitError.userCancelled }.buy("crystals.100")
    XCTAssertEqual(thrown, .cancelled)

    let store = makeStore()
    try await session.setSimulatedError(
      .generic(.networkError(URLError(.notConnectedToInternet))), forAPI: .purchase)
    let offline = await store.buy("crystals.100")
    XCTAssertEqual(offline, .failed)

    try await session.setSimulatedError(nil, forAPI: .purchase)
    let unknown = await store.buy("no.such.id")
    XCTAssertEqual(unknown, .failed)
    XCTAssertEqual(page.pushes, [])
  }

  // Bug: a forged or damaged transaction is granted.
  func testATransactionThatDoesNotVerifyIsNeverDelivered() async throws {
    try await session.setSimulatedError(.verification(.invalidSignature), forAPI: .verification)
    let store = makeStore()
    store.start()

    let answer = await store.buy("crystals.100")

    XCTAssertEqual(answer, .failed)
    try await expectPushes(0)
    let records = await store.records()
    XCTAssertEqual(records, [])
  }

  // Bug: a purchase paid outside buy (a promo code, another device) never reaches the game.
  func testAPurchaseMadeElsewhereIsPushed() async throws {
    let store = makeStore()
    store.start()

    let transaction = try await session.buyProduct(identifier: "crystals.500")

    try await expectPushes(1)
    XCTAssertEqual(
      page.pushes, [.init(store: "crystals.500", transactionId: String(transaction.id))])
  }

  // Bug: money taken while the page was loading is lost until the next launch.
  func testAPushThePageDidNotTakeIsRepeatedInTheForeground() async throws {
    let store = makeStore()
    store.start()
    page.isReady = false
    let answer = await store.buy("crystals.100")
    XCTAssertEqual(answer, .purchased)
    try await expectPushes(0)

    page.isReady = true
    NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
    try await expectPushes(1)

    NotificationCenter.default.post(name: UIApplication.didBecomeActiveNotification, object: nil)
    try await expectPushes(1)
  }

  // Bug: a double tap opens two payment sheets.
  func testASecondBuyDuringTheFirstFails() async throws {
    let store = makeStore()

    async let first = store.buy("crystals.100")
    async let second = store.buy("crystals.500")
    let answers = await [first, second]

    XCTAssertEqual(answers.filter { $0 == .purchased }.count, 1)
    XCTAssertEqual(answers.filter { $0 == .failed }.count, 1)
    let records = await store.records()
    XCTAssertEqual(records.count, 1)
  }

  // Bug: StoreKit waits for a sign-in for ever and the shop is dead; or the way out of that
  // loses the money, or lets the player pay twice.
  func testASilentStoreKitEndsTheBuyAndALatePaymentIsStillDelivered() async throws {
    var sheets: [String] = []
    let store = makeStore(buyLimit: 1) { product in
      sheets.append(product.id)
      if product.id == "crystals.100" { try await Task.sleep(nanoseconds: 4_000_000_000) }
      return try await PurchasesStore.confirmInScene(product)
    }
    let started = Date()

    let silent = await store.buy("crystals.100")
    XCTAssertEqual(silent, .failed)
    XCTAssertLessThan(Date().timeIntervalSince(started), 3)

    let again = await store.buy("crystals.100")
    XCTAssertEqual(again, .failed)
    let other = await store.buy("crystals.500")
    XCTAssertEqual(other, .purchased)

    try await expectPushes(2)
    XCTAssertEqual(page.pushes.map(\.store), ["crystals.500", "crystals.100"])
    XCTAssertEqual(sheets, ["crystals.100", "crystals.500"])

    let free = await store.buy("crystals.500")
    XCTAssertEqual(free, .purchased)
  }
}
