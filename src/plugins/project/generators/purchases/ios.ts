/**
 * @file project plugin generator — the purchases crate's Swift package for iOS: its manifest,
 * `PurchasesStore.swift` (the StoreKit 2 logic) and the Tauri plugin class over it. The store
 * knows nothing of Tauri, so the StoreKit tests in `__tests__/ios/purchases/` compile its exact
 * text into a small host app.
 */
import { SHELL_GENERATED_NOTICE } from "../shell/rust";
import type { Artifact } from "../types";
import { CRATE_NAME, PURCHASES_IOS_INIT, PURCHASES_PLUGIN_CLASS } from "./rust";

/**
 * How long one `buy` may stay without StoreKit's answer, in seconds. StoreKit itself has no
 * limit: a player who is signed out of the App Store gets Apple's sign-in sheet, and `purchase`
 * waits for it for ever. The app stays active under that sheet, so nothing tells the two apart.
 * Long enough to type a password and confirm the payment.
 */
const BUY_LIMIT_SECONDS = 120;

/**
 * The native half of `__MOKU_NATIVE__.purchases` (shell contract v1) on StoreKit 2. Everything
 * lives on the main actor, so no state is shared between threads. A paid transaction is handed
 * to the page by `deliver` and stays unfinished until the game calls `finish`, so that StoreKit,
 * by Apple's documentation, gives it back on the next launch.
 */
export const PURCHASES_STORE_SWIFT = String.raw`// ${SHELL_GENERATED_NOTICE}
import Foundation
import os
import StoreKit
import UIKit

/// StoreKit 2 behind globalThis.__MOKU_NATIVE__.purchases: products, buy, records, finish.
@MainActor
final class PurchasesStore {
  /// Hands one paid transaction to the page; false when the page did not take it.
  typealias Deliver = @MainActor (_ store: String, _ transactionId: String) async -> Bool

  /// Opens Apple's payment sheet and waits for its answer.
  typealias Confirm = @MainActor (_ product: Product) async throws -> Product.PurchaseResult

  /// What buy answers, in the words of the shell contract.
  enum Answer: String {
    case purchased, pending, cancelled, failed
  }

  /// One product as the page sees it: the price is Apple's own localized text.
  struct Offer: Equatable {
    let id: String
    let displayPrice: String
  }

  /// One purchase the game has to know of; since is in milliseconds. Paid and not finished:
  /// from the store, with its transaction. Waiting for a parent: from our journal, without one.
  struct Record: Equatable {
    let store: String
    let transactionId: String?
    let since: Double
  }

  /// The way back to the caller of one buy: StoreKit and the time limit race, the first wins.
  private final class Reply {
    private var continuation: CheckedContinuation<Answer, Never>?
    var isOpen: Bool { continuation != nil }

    init(_ continuation: CheckedContinuation<Answer, Never>) {
      self.continuation = continuation
    }

    func send(_ answer: Answer) {
      continuation?.resume(returning: answer)
      continuation = nil
    }
  }

  private let log = Logger(subsystem: "app.moku.purchases", category: "store")
  private let deliver: Deliver
  private let confirm: Confirm
  private let buyLimit: TimeInterval
  private let journal: PurchasesJournal
  /// Paid and not finished, as this run knows them. StoreKit's own unfinished list is not enough:
  /// on iOS 27.0 its local test store shows only the newest of two (__tests__/ios/purchases).
  private var held: [UInt64: Transaction] = [:]
  private var finished: Set<UInt64> = []
  /// Transactions the page has, or is being given right now.
  private var pushed: Set<UInt64> = []
  /// Products StoreKit still owes an answer for, also after buy itself gave up waiting.
  private var unanswered: Set<String> = []
  private var isBuying = false
  /// Products paid since their last payment sheet was opened.
  private var paidSinceSheet: Set<String> = []
  private var updates: Task<Void, Never>?
  private var foreground: NSObjectProtocol?

  init(
    buyLimit: TimeInterval = ${BUY_LIMIT_SECONDS},
    journal: PurchasesJournal,
    confirm: @escaping Confirm = PurchasesStore.confirmInScene,
    deliver: @escaping Deliver
  ) {
    self.buyLimit = buyLimit
    self.journal = journal
    self.confirm = confirm
    self.deliver = deliver
  }

  deinit {
    updates?.cancel()
    if let foreground { NotificationCenter.default.removeObserver(foreground) }
  }

  /// Starts listening. Call it as soon as the app launches: transactions paid while the app was
  /// away arrive here, and StoreKit may drop what nobody listens for.
  func start() {
    guard updates == nil else { return }
    updates = Task { [weak self] in
      for await result in Transaction.updates { self?.receive(result) }
    }

    // A push the page did not take (it was still loading, or gone) is tried again here.
    foreground = NotificationCenter.default.addObserver(
      forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main
    ) { [weak self] _ in
      Task { await self?.pushUnfinished() }
    }
  }

  /// The products the store knows, in the asked order; an unknown id is left out.
  func products(_ ids: [String]) async throws -> [Offer] {
    let found = try await Product.products(for: ids)
    return ids.compactMap { id in
      found.first { $0.id == id }.map { Offer(id: id, displayPrice: $0.displayPrice) }
    }
  }

  /// Sells one product. One buy at a time, and it always ends: when StoreKit is silent for
  /// buyLimit seconds the answer is failed. The purchase itself cannot be called back, so it
  /// stays awaited: paid later, it is delivered like any other, and until StoreKit answers the
  /// same product is refused, which keeps the player from paying twice.
  func buy(_ store: String) async -> Answer {
    guard !isBuying, !unanswered.contains(store) else { return .failed }
    isBuying = true
    defer { isBuying = false }
    unanswered.insert(store)

    return await withCheckedContinuation { continuation in
      let reply = Reply(continuation)
      let limit = Task {
        try await Task.sleep(nanoseconds: UInt64(buyLimit * 1_000_000_000))
        log.error("StoreKit gave no answer for \(store, privacy: .public) in time")
        reply.send(.failed)
      }
      Task {
        let answer = await purchase(store, wanted: { reply.isOpen })
        unanswered.remove(store)
        limit.cancel()
        reply.send(answer)
      }
    }
  }

  /// Every paid transaction the game has not finished, the oldest first, then every purchase that
  /// waits for a parent.
  func records() async -> [Record] {
    await readUnfinished()
    let paid = held.values.sorted { $0.id < $1.id }.map { transaction in
      Record(
        store: transaction.productID,
        transactionId: String(transaction.id),
        since: transaction.purchaseDate.timeIntervalSince1970 * 1000
      )
    }
    let waiting = journal.waiting.sorted { $0.key < $1.key }.map { store, since in
      Record(store: store, transactionId: nil, since: since)
    }
    return paid + waiting
  }

  /// Tells Apple the game granted the transaction. One that is not there is finished already.
  func finish(_ transactionId: String) async {
    guard let id = UInt64(transactionId) else { return }
    if held[id] == nil { await readUnfinished() }
    guard let transaction = held.removeValue(forKey: id) else { return }
    finished.insert(id)
    await transaction.finish()
  }

  /// One purchase from the product lookup to StoreKit's answer.
  private func purchase(_ store: String, wanted: () -> Bool) async -> Answer {
    do {
      // Paid already and not granted yet: StoreKit would answer with that same transaction.
      await readUnfinished()
      if let owned = held.values.first(where: { $0.productID == store }) {
        push(owned)
        return .purchased
      }

      // The lookup can be slow offline: no payment sheet after buy has already answered.
      guard let product = try await Product.products(for: [store]).first, wanted() else {
        return .failed
      }
      let settled = finished
      paidSinceSheet.remove(store)
      switch try await confirm(product) {
      case .success(let result):
        // Until a finish is through, StoreKit answers a new buy with that old transaction. It is
        // no new purchase: no money is taken and nothing would arrive.
        let isNew = !settled.contains(result.unsafePayloadValue.id)
        return receive(result) && isNew ? .purchased : .failed
      case .pending:
        // A quick approval can overtake this answer, and then nothing waits any more.
        if !paidSinceSheet.contains(store) { journal.add(store) }
        return .pending
      case .userCancelled: return .cancelled
      @unknown default: return .failed
      }
    } catch StoreKitError.userCancelled {
      return .cancelled
    } catch {
      log.error("purchase failed: \(String(describing: error), privacy: .public)")
      return .failed
    }
  }

  /// Apple's payment sheet, in the scene the player looks at.
  static func confirmInScene(_ product: Product) async throws -> Product.PurchaseResult {
    guard #available(iOS 17.0, *) else { return try await product.purchase() }
    let scenes = UIApplication.shared.connectedScenes
    guard let scene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first
    else { throw StoreKitError.unknown }
    return try await product.purchase(confirmIn: scene)
  }

  /// Adds what StoreKit lists as unfinished to what this run already holds.
  private func readUnfinished() async {
    for await result in Transaction.unfinished { hold(result) }
  }

  private func pushUnfinished() async {
    await readUnfinished()
    for transaction in held.values { push(transaction) }
  }

  /// Takes a transaction from StoreKit and pushes it; false when its signature does not hold.
  @discardableResult
  private func receive(_ result: VerificationResult<Transaction>) -> Bool {
    guard let transaction = hold(result) else { return false }
    if held[transaction.id] != nil { push(transaction) }
    return true
  }

  /// Keeps a verified transaction until finish. An unverified one is neither delivered nor
  /// finished, one finished in this run is not taken back from a list that lags behind, and one
  /// Apple refunded is dropped.
  @discardableResult
  private func hold(_ result: VerificationResult<Transaction>) -> Transaction? {
    switch result {
    case .verified(let transaction) where transaction.revocationDate != nil:
      drop(transaction)
      return nil
    case .verified(let transaction):
      if !finished.contains(transaction.id) {
        held[transaction.id] = transaction
        paidSinceSheet.insert(transaction.productID)
        journal.remove(transaction.productID)
      }
      return transaction
    case .unverified(let transaction, let error):
      log.error("transaction \(transaction.id) refused: \(String(describing: error), privacy: .public)")
      return nil
    }
  }

  /// Forgets a refunded transaction and finishes it, or StoreKit would list it for ever.
  private func drop(_ transaction: Transaction) {
    held[transaction.id] = nil
    finished.insert(transaction.id)
    Task { await transaction.finish() }
  }

  /// Gives a transaction to the page once per run. StoreKit repeats itself: the same purchase can
  /// come from buy, from updates and from the unfinished list.
  private func push(_ transaction: Transaction) {
    guard pushed.insert(transaction.id).inserted else { return }
    Task {
      let taken = await deliver(transaction.productID, String(transaction.id))
      if !taken { pushed.remove(transaction.id) }
    }
  }
}

/// Purchases that wait for a parent (Ask to Buy), by store id, with the time of the request in
/// milliseconds. StoreKit answers "pending" once and never lists such a purchase, so without this
/// file a restart would forget it. A paid transaction of the product ends the entry. A refusal is
/// never told to the app: how long an entry counts is the game engine's rule, by its time.
@MainActor
final class PurchasesJournal {
  private(set) var waiting: [String: Double] = [:]
  private let file: URL
  private let log = Logger(subsystem: "app.moku.purchases", category: "journal")

  init(file: URL = PurchasesJournal.defaultFile) {
    self.file = file
    // No file yet is the usual case; an unreadable one is lost, and an entry only delays a buy.
    guard let data = try? Data(contentsOf: file) else { return }
    waiting = (try? JSONDecoder().decode([String: Double].self, from: data)) ?? [:]
  }

  func add(_ store: String) {
    waiting[store] = Date().timeIntervalSince1970 * 1000
    save()
  }

  func remove(_ store: String) {
    guard waiting.removeValue(forKey: store) != nil else { return }
    save()
  }

  private func save() {
    do {
      let directory = file.deletingLastPathComponent()
      try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
      try JSONEncoder().encode(waiting).write(to: file, options: .atomic)
    } catch {
      log.error("journal not saved: \(String(describing: error), privacy: .public)")
    }
  }

  nonisolated static var defaultFile: URL {
    FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("moku-purchases/waiting.json")
  }
}
`;

/** The Swift package. The Tauri API lands in `.tauri/` beside it: the crate's build script copies it. */
const PACKAGE_SWIFT = `// swift-tools-version:5.5
// ${SHELL_GENERATED_NOTICE}
import PackageDescription

let package = Package(
  name: "${CRATE_NAME}",
  // StoreKit 2 starts at iOS 15.
  platforms: [.macOS(.v10_13), .iOS(.v15)],
  products: [
    .library(name: "${CRATE_NAME}", type: .static, targets: ["${CRATE_NAME}"])
  ],
  dependencies: [.package(name: "Tauri", path: "../.tauri/tauri-api")],
  targets: [
    .target(name: "${CRATE_NAME}", dependencies: [.byName(name: "Tauri")], path: "Sources")
  ]
)
`;

/**
 * The Tauri plugin class: the four commands over {@link PURCHASES_STORE_SWIFT}, answering in the
 * same envelopes as the Kotlin class, and the push of a paid transaction to the page.
 */
const PLUGIN_SWIFT = String.raw`// ${SHELL_GENERATED_NOTICE}
import Foundation
import Tauri
import WebKit

/// products: the store ids to describe.
struct ProductsArgs: Decodable {
  let ids: [String]
}

/// buy: the store id. Its kind changes nothing here: StoreKit knows the product's type.
struct BuyArgs: Decodable {
  let store: String
}

/// finish: the transaction. StoreKit finishes a consumable and a one-time product the same way.
struct FinishArgs: Decodable {
  let transactionId: String
}

/// StoreKit 2 behind globalThis.__MOKU_NATIVE__.purchases: products, buy, records, finish.
/// Tauri calls the commands on its own queue; the store lives on the main actor.
class ${PURCHASES_PLUGIN_CLASS}: Plugin {
  @MainActor private weak var webview: WKWebView?
  @MainActor private lazy var store = PurchasesStore(
    journal: PurchasesJournal(),
    deliver: { [weak self] store, transactionId in
      await self?.push(store, transactionId) ?? false
    }
  )

  override init() {
    super.init()
    // At launch, before there is a page: StoreKit may drop what nobody listens for.
    Task { @MainActor in store.start() }
  }

  @objc open override func load(webview: WKWebView) {
    Task { @MainActor in self.webview = webview }
  }

  @objc public func products(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ProductsArgs.self)
    Task { @MainActor in
      do {
        let items = try await store.products(args.ids).map { offer -> [String: Any] in
          ["id": offer.id, "displayPrice": offer.displayPrice]
        }
        invoke.resolve(["items": items])
      } catch {
        invoke.reject("purchases: product query failed (\(error))")
      }
    }
  }

  @objc public func buy(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(BuyArgs.self)
    Task { @MainActor in
      let answer = await store.buy(args.store)
      invoke.resolve(["answer": answer.rawValue])
    }
  }

  @objc public func records(_ invoke: Invoke) {
    Task { @MainActor in
      let records = await store.records().map { record -> [String: Any] in
        // The page drops a record without the key transactionId: a missing one is written as null.
        [
          "store": record.store,
          "state": record.transactionId == nil ? "pending" : "purchased",
          "transactionId": record.transactionId ?? NSNull(),
          "since": record.since,
          "source": record.transactionId == nil ? "journal" : "store",
        ]
      }
      invoke.resolve(["records": records])
    }
  }

  @objc public func finish(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(FinishArgs.self)
    Task { @MainActor in
      await store.finish(args.transactionId)
      invoke.resolve()
    }
  }

  /// Gives one paid transaction to the page; false when there is no page contract to take it.
  @MainActor
  private func push(_ store: String, _ transactionId: String) async -> Bool {
    let detail = ["store": store, "transactionId": transactionId]
    guard let webview,
      let json = try? JSONEncoder().encode(detail)
    else { return false }
    let script = """
      globalThis.__MOKU_NATIVE_PUSH__
        ? (globalThis.__MOKU_NATIVE_PUSH__("purchase", \(String(decoding: json, as: UTF8.self))), true)
        : false
      """
    return (try? await webview.evaluateJavaScript(script)) as? Bool ?? false
  }
}

// Public, or Xcode 27 makes the symbol local to the library and Rust cannot link it.
@_cdecl("${PURCHASES_IOS_INIT}")
public func initPlugin() -> Plugin {
  return ${PURCHASES_PLUGIN_CLASS}()
}
`;

/**
 * Generates the purchases crate's Swift package, paths relative to the crate root. No file
 * differs per profile.
 *
 * @returns Artifacts for the package manifest, the StoreKit logic and the plugin class.
 * @example
 * ```ts
 * purchasesIosArtifacts().map(artifact => artifact.path);
 * // ["ios/Package.swift", "ios/Sources/PurchasesStore.swift", "ios/Sources/MokuPurchasesPlugin.swift"]
 * ```
 */
export function purchasesIosArtifacts(): Artifact[] {
  return [
    { path: "ios/Package.swift", content: PACKAGE_SWIFT },
    { path: "ios/Sources/PurchasesStore.swift", content: PURCHASES_STORE_SWIFT },
    { path: `ios/Sources/${PURCHASES_PLUGIN_CLASS}.swift`, content: PLUGIN_SWIFT }
  ];
}
