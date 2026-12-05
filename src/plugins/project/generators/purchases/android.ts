/**
 * @file project plugin generator — the purchases crate's Android library module: Gradle
 * build with the Play Billing pin, manifest, R8 keep rules and `MokuPurchasesPlugin.kt`.
 */
import { SHELL_GENERATED_NOTICE } from "../shell/rust";
import type { Artifact } from "../types";
import { PURCHASES_ANDROID_PACKAGE, PURCHASES_PLUGIN_CLASS } from "./rust";

/**
 * The Play Billing library, pinned exactly: 8 is accepted for app updates until 2027-08-31
 * (7 is refused since 2026-11-01), and a floating `8.+` would break reproducible builds.
 */
export const BILLING_DEPENDENCY = "com.android.billingclient:billing-ktx:8.0.0";

/** Where the Kotlin sources live inside the module, one folder per package segment. */
const KOTLIN_DIRECTORY = `android/src/main/java/${PURCHASES_ANDROID_PACKAGE.replaceAll(".", "/")}`;

/** The library module's Gradle build: the shell's, plus Play Billing. */
const BUILD_GRADLE = `// ${SHELL_GENERATED_NOTICE}
plugins {
    id("com.android.library")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "${PURCHASES_ANDROID_PACKAGE}"
    compileSdk = 37

    defaultConfig {
        minSdk = 24
        consumerProguardFiles("proguard-rules.pro")
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }

    kotlinOptions {
        jvmTarget = "1.8"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.9.0")
    implementation("androidx.appcompat:appcompat:1.6.0")
    implementation("${BILLING_DEPENDENCY}")
    implementation(project(":tauri-android"))
}
`;

/**
 * The library manifest: the namespace comes from Gradle, and the billing AAR merges
 * `com.android.vending.BILLING` itself, so it declares nothing.
 */
const MANIFEST = `<?xml version="1.0" encoding="utf-8"?>
<!-- ${SHELL_GENERATED_NOTICE} -->
<manifest xmlns:android="http://schemas.android.com/apk/res/android" />
`;

/** Consumer R8 rules: the app's release build is minified, and nothing here may be renamed. */
const PROGUARD_RULES = `# ${SHELL_GENERATED_NOTICE}
# Rust loads the plugin class by name and Jackson fills the argument classes by reflection.
-keep class ${PURCHASES_ANDROID_PACKAGE}.** { *; }
# Play Billing talks to the Play Store app through this AIDL interface.
-keep class com.android.vending.billing.** { *; }
`;

/**
 * The native half of `__MOKU_NATIVE__.purchases` (shell contract v1) on Play Billing 8.
 * Every piece of state lives on one worker thread: the commands, the billing callbacks and
 * the queries, consumes and acknowledges all hop onto it, and only `launchBillingFlow` runs
 * on the UI thread, as Play Billing requires. One buy is open at a time and is always
 * released: by its answer, a failed launch, a setup or connection error, or `onDestroy`.
 */
const PLUGIN_KT = `// ${SHELL_GENERATED_NOTICE}
package ${PURCHASES_ANDROID_PACKAGE}

import android.app.Activity
import android.webkit.WebView
import androidx.appcompat.app.AppCompatActivity
import app.tauri.annotation.Command
import app.tauri.annotation.InvokeArg
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import com.android.billingclient.api.AcknowledgePurchaseParams
import com.android.billingclient.api.BillingClient
import com.android.billingclient.api.BillingClient.BillingResponseCode
import com.android.billingclient.api.BillingClient.ProductType
import com.android.billingclient.api.BillingClientStateListener
import com.android.billingclient.api.BillingFlowParams
import com.android.billingclient.api.BillingResult
import com.android.billingclient.api.ConsumeParams
import com.android.billingclient.api.PendingPurchasesParams
import com.android.billingclient.api.ProductDetails
import com.android.billingclient.api.Purchase
import com.android.billingclient.api.Purchase.PurchaseState
import com.android.billingclient.api.PurchasesUpdatedListener
import com.android.billingclient.api.QueryProductDetailsParams
import com.android.billingclient.api.QueryPurchasesParams
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import org.json.JSONArray
import org.json.JSONObject

/** products: the store ids to describe. */
@InvokeArg
class ProductsArgs {
    var ids: List<String> = emptyList()
}

/** buy: the store id, and how the product is used up (consumable or once). */
@InvokeArg
class BuyArgs {
    var store: String = ""
    var kind: String = ""
}

/** finish: the purchase token, and how the product is used up (consumable or once). */
@InvokeArg
class FinishArgs {
    var transactionId: String = ""
    var kind: String = ""
}

/** Play Billing 8 behind globalThis.__MOKU_NATIVE__.purchases: products, buy, records, finish. */
@TauriPlugin
class ${PURCHASES_PLUGIN_CLASS}(private val activity: Activity) : Plugin(activity) {
    /** A command waiting for the connection: what runs once connected, and what runs on an error. */
    private class Waiter(val ready: (BillingClient) -> Unit, val failed: (String) -> Unit)

    /** The one buy in flight: its product and the invoke its answer resolves. */
    private class OpenBuy(val store: String, val invoke: Invoke)

    @Volatile private var webView: WebView? = null
    @Volatile private var billing: BillingClient? = null
    // Every query, consume and acknowledge, and every field below, lives on this one thread.
    private val worker = Executors.newSingleThreadExecutor()
    private val details = HashMap<String, ProductDetails>()
    private val pushed = HashSet<String>()
    private val waiting = ArrayList<Waiter>()
    private var connecting = false
    private var openBuy: OpenBuy? = null

    override fun load(webView: WebView) {
        this.webView = webView
        billing = BillingClient.newBuilder(activity)
            .setListener(PurchasesUpdatedListener { result, purchases ->
                post { purchasesUpdated(result, purchases.orEmpty()) }
            })
            .enablePendingPurchases(PendingPurchasesParams.newBuilder().enableOneTimeProducts().build())
            .enableAutoServiceReconnection()
            .build()
    }

    override fun onResume(activity: AppCompatActivity) {
        super.onResume(activity)
        // Google's advice: a purchase may have completed while the app was away.
        connected(Waiter({ client ->
            queryOwned(client, { owned -> for (purchase in owned) pushIfPurchased(purchase) }, {})
        }, {}))
    }

    override fun onDestroy(activity: AppCompatActivity) {
        // Only this plugin's own activity going away ends the connection and the worker.
        if (activity === this.activity) {
            post {
                openBuy?.let { release(it, FAILED) }
                failWaiting("purchases: the activity is gone")
                billing?.endConnection()
                billing = null
            }
            worker.shutdown()
        }
        super.onDestroy(activity)
    }

    @Command
    fun products(invoke: Invoke) {
        val ids = invoke.parseArgs(ProductsArgs::class.java).ids.distinct()
        val reject = { message: String -> invoke.reject(message) }
        connected(Waiter({ client ->
            queryDetails(client, ids, { found ->
                val items = JSONArray()
                for (id in ids) {
                    val product = found[id] ?: continue
                    val item = JSObject()
                    item.put("id", id)
                    item.put("displayPrice", priceOf(product) ?: JSONObject.NULL)
                    items.put(item)
                }
                val result = JSObject()
                result.put("items", items)
                invoke.resolve(result)
            }, reject)
        }, reject))
    }

    @Command
    fun buy(invoke: Invoke) {
        val args = invoke.parseArgs(BuyArgs::class.java)
        post {
            if (openBuy != null) {
                // Only one buy at a time: the second one is refused, the first stays open.
                resolveAnswer(invoke, FAILED)
            } else {
                val open = OpenBuy(args.store, invoke)
                openBuy = open
                connected(Waiter({ client -> startBuy(client, open) }, { release(open, FAILED) }))
            }
        }
    }

    @Command
    fun records(invoke: Invoke) {
        val reject = { message: String -> invoke.reject(message) }
        connected(Waiter({ client ->
            queryOwned(client, { owned ->
                val records = JSONArray()
                for (purchase in owned) {
                    // Other states are skipped; a consumed purchase is not listed by Play at all.
                    val state = stateOf(purchase) ?: continue
                    for (store in purchase.products) records.put(record(store, state, purchase))
                }
                val result = JSObject()
                result.put("records", records)
                invoke.resolve(result)
            }, reject)
        }, reject))
    }

    @Command
    fun finish(invoke: Invoke) {
        val args = invoke.parseArgs(FinishArgs::class.java)
        val done = { code: Int -> finished(invoke, code) }
        val reject = { message: String -> invoke.reject(message) }
        when (args.kind) {
            "consumable" -> consume(args.transactionId, done, reject)
            "once" -> acknowledge(args.transactionId, done, reject)
            else -> invoke.reject("purchases: finish needs the kind consumable or once, not " + args.kind)
        }
    }

    /** Runs a block on the worker; after onDestroy the worker refuses it and it is dropped. */
    private fun post(block: () -> Unit) {
        try {
            worker.execute { block() }
        } catch (error: RejectedExecutionException) {
            // The activity is gone: nothing is left to answer.
        }
    }

    /** Runs the waiter once the client is connected; a setup error fails it with the code. */
    private fun connected(waiter: Waiter) {
        post {
            val client = billing
            when {
                client == null -> waiter.failed(NOT_READY)
                client.isReady -> waiter.ready(client)
                else -> {
                    waiting.add(waiter)
                    if (!connecting) {
                        connecting = true
                        client.startConnection(object : BillingClientStateListener {
                            override fun onBillingSetupFinished(result: BillingResult) {
                                post { setupFinished(client, result) }
                            }

                            override fun onBillingServiceDisconnected() {
                                post { disconnected() }
                            }
                        })
                    }
                }
            }
        }
    }

    private fun setupFinished(client: BillingClient, result: BillingResult) {
        connecting = false
        if (result.responseCode != BillingResponseCode.OK) {
            failWaiting("purchases: billing setup failed (code " + result.responseCode + ")")
            return
        }
        val queued = ArrayList(waiting)
        waiting.clear()
        for (waiter in queued) waiter.ready(client)
    }

    private fun disconnected() {
        connecting = false
        failWaiting("purchases: billing service disconnected")
        openBuy?.let { release(it, FAILED) }
    }

    private fun failWaiting(message: String) {
        val queued = ArrayList(waiting)
        waiting.clear()
        for (waiter in queued) waiter.failed(message)
    }

    private fun queryDetails(
        client: BillingClient,
        ids: List<String>,
        found: (Map<String, ProductDetails>) -> Unit,
        failed: (String) -> Unit
    ) {
        if (ids.isEmpty()) {
            found(emptyMap())
            return
        }
        val products = ids.map { id ->
            QueryProductDetailsParams.Product.newBuilder()
                .setProductId(id)
                .setProductType(ProductType.INAPP)
                .build()
        }
        val params = QueryProductDetailsParams.newBuilder().setProductList(products).build()
        client.queryProductDetailsAsync(params) { result, answer ->
            post {
                if (result.responseCode == BillingResponseCode.OK) {
                    // Cached by id: a buy of a product the page listed needs no second query.
                    for (product in answer.productDetailsList) details[product.productId] = product
                    found(ids.mapNotNull { id -> details[id]?.let { id to it } }.toMap())
                } else {
                    failed("purchases: product query failed (code " + result.responseCode + ")")
                }
            }
        }
    }

    private fun queryOwned(client: BillingClient, owned: (List<Purchase>) -> Unit, failed: (String) -> Unit) {
        val params = QueryPurchasesParams.newBuilder().setProductType(ProductType.INAPP).build()
        client.queryPurchasesAsync(params) { result, purchases ->
            post {
                if (result.responseCode == BillingResponseCode.OK) {
                    owned(purchases)
                } else {
                    failed("purchases: purchase query failed (code " + result.responseCode + ")")
                }
            }
        }
    }

    private fun startBuy(client: BillingClient, open: OpenBuy) {
        val cached = details[open.store]
        if (cached != null) {
            launch(client, open, cached)
            return
        }
        queryDetails(client, listOf(open.store), { found ->
            val product = found[open.store]
            // A product the store does not know cannot be bought.
            if (product == null) release(open, FAILED) else launch(client, open, product)
        }, { release(open, FAILED) })
    }

    private fun launch(client: BillingClient, open: OpenBuy, product: ProductDetails) {
        if (openBuy !== open) return
        val params = BillingFlowParams.newBuilder()
            .setProductDetailsParamsList(
                listOf(BillingFlowParams.ProductDetailsParams.newBuilder().setProductDetails(product).build())
            )
            .build()
        // Play Billing shows its sheet from the UI thread; the answer comes from the listener.
        activity.runOnUiThread {
            val result = client.launchBillingFlow(activity, params)
            post { launched(client, open, result.responseCode) }
        }
    }

    private fun launched(client: BillingClient, open: OpenBuy, code: Int) {
        when (code) {
            BillingResponseCode.OK -> Unit
            // Owned and not finished yet (a crash before finish): deliver it instead of failing.
            BillingResponseCode.ITEM_ALREADY_OWNED -> alreadyOwned(client, open)
            else -> release(open, FAILED)
        }
    }

    private fun purchasesUpdated(result: BillingResult, purchases: List<Purchase>) {
        val open = openBuy
        when (result.responseCode) {
            BillingResponseCode.OK -> {
                for (purchase in purchases) pushIfPurchased(purchase)
                // Another purchase completing does not answer the open buy: it stays open.
                if (open != null) {
                    val mine = purchases.firstOrNull { it.products.contains(open.store) }
                    if (mine != null) release(open, stateOf(mine) ?: FAILED)
                }
            }
            BillingResponseCode.USER_CANCELED -> if (open != null) release(open, "cancelled")
            BillingResponseCode.ITEM_ALREADY_OWNED -> if (open != null) billing?.let { alreadyOwned(it, open) }
            else -> if (open != null) release(open, FAILED)
        }
    }

    private fun alreadyOwned(client: BillingClient, open: OpenBuy) {
        queryOwned(client, { owned ->
            for (purchase in owned) pushIfPurchased(purchase)
            val mine = owned.firstOrNull { it.products.contains(open.store) }
            release(open, mine?.let { stateOf(it) } ?: FAILED)
        }, { release(open, FAILED) })
    }

    private fun consume(token: String, done: (Int) -> Unit, failed: (String) -> Unit) {
        connected(Waiter({ client ->
            val params = ConsumeParams.newBuilder().setPurchaseToken(token).build()
            client.consumeAsync(params) { result, _ -> post { done(result.responseCode) } }
        }, failed))
    }

    private fun acknowledge(token: String, done: (Int) -> Unit, failed: (String) -> Unit) {
        connected(Waiter({ client ->
            queryOwned(client, { owned ->
                if (owned.any { it.purchaseToken == token && it.isAcknowledged }) {
                    // Already acknowledged: nothing is left to tell the store.
                    done(BillingResponseCode.OK)
                } else {
                    val params = AcknowledgePurchaseParams.newBuilder().setPurchaseToken(token).build()
                    client.acknowledgePurchase(params) { result -> post { done(result.responseCode) } }
                }
            }, failed)
        }, failed))
    }

    private fun finished(invoke: Invoke, code: Int) {
        // ITEM_NOT_OWNED: consumed already, so the transaction is finished either way.
        if (code == BillingResponseCode.OK || code == BillingResponseCode.ITEM_NOT_OWNED) {
            invoke.resolve(JSObject())
        } else {
            invoke.reject("purchases: finish failed (code " + code + ")")
        }
    }

    private fun release(open: OpenBuy, answer: String) {
        if (openBuy !== open) return
        openBuy = null
        resolveAnswer(open.invoke, answer)
    }

    private fun resolveAnswer(invoke: Invoke, answer: String) {
        val result = JSObject()
        result.put("answer", answer)
        invoke.resolve(result)
    }

    private fun stateOf(purchase: Purchase): String? = when (purchase.purchaseState) {
        PurchaseState.PURCHASED -> "purchased"
        PurchaseState.PENDING -> "pending"
        else -> null
    }

    private fun record(store: String, state: String, purchase: Purchase): JSObject {
        val record = JSObject()
        record.put("store", store)
        record.put("state", state)
        record.put("transactionId", purchase.purchaseToken)
        record.put("since", purchase.purchaseTime)
        record.put("source", "store")
        return record
    }

    /** Pushes a paid purchase to the page, once per token per process; pending ones wait. */
    private fun pushIfPurchased(purchase: Purchase) {
        if (purchase.purchaseState != PurchaseState.PURCHASED) return
        val view = webView ?: return
        if (!pushed.add(purchase.purchaseToken)) return
        for (store in purchase.products) push(view, store, purchase.purchaseToken)
    }

    private fun push(view: WebView, store: String, transactionId: String) {
        val detail = JSObject()
        detail.put("store", store)
        detail.put("transactionId", transactionId)
        val script = "globalThis.__MOKU_NATIVE_PUSH__ && globalThis.__MOKU_NATIVE_PUSH__(" + JSONObject.quote("purchase") + ", " + detail.toString() + ")"
        view.post { view.evaluateJavascript(script, null) }
    }

    @Suppress("DEPRECATION")
    private fun priceOf(product: ProductDetails): String? = product.oneTimePurchaseOfferDetails?.formattedPrice

    companion object {
        private const val FAILED = "failed"
        private const val NOT_READY = "purchases: billing is not ready yet"
    }
}
`;

/**
 * Generates the purchases crate's Android library module, paths relative to the crate
 * root. No file differs per profile.
 *
 * @returns Artifacts for the Gradle build, manifest, R8 rules and the plugin class.
 * @example
 * ```ts
 * purchasesAndroidArtifacts()[0]?.content.includes("billing-ktx:8.0.0"); // true
 * ```
 */
export function purchasesAndroidArtifacts(): Artifact[] {
  return [
    { path: "android/build.gradle.kts", content: BUILD_GRADLE },
    { path: "android/src/main/AndroidManifest.xml", content: MANIFEST },
    { path: "android/proguard-rules.pro", content: PROGUARD_RULES },
    { path: `${KOTLIN_DIRECTORY}/${PURCHASES_PLUGIN_CLASS}.kt`, content: PLUGIN_KT }
  ];
}
