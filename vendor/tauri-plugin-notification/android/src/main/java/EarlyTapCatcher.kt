// moku: not in upstream tauri-plugin-notification.

package app.tauri.notification

import android.app.Activity
import android.app.Application
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Intent
import android.database.Cursor
import android.net.Uri
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.core.util.Consumer

/**
 * Catches a notification tap that reaches the activity before the plugin has loaded.
 *
 * When Android drops a backgrounded game's process but keeps its task, a tap recreates the
 * activity with its old launch intent and hands the tap to `onNewIntent` right away, before
 * Tauri has loaded any plugin. `PluginManager` passes `onNewIntent` only to loaded plugins, so
 * upstream loses that tap. This provider starts with the process, before any activity, and
 * listens to `onNewIntent` of every activity from its creation; a tap that comes while no
 * plugin is loaded is kept here, and `NotificationPlugin.load` takes it.
 */
class EarlyTapCatcher : ContentProvider() {
  companion object {
    private val lock = Any()
    private var early: Intent? = null

    /** Returns the tap intent kept before the plugin loaded, once, or null. */
    fun take(): Intent? = synchronized(lock) {
      val intent = early
      early = null
      intent
    }

    private fun keep(intent: Intent) {
      if (NotificationPlugin.instance != null) return // a loaded plugin gets it itself
      if (!intent.hasExtra(NOTIFICATION_INTENT_KEY)) return
      synchronized(lock) { early = intent }
    }
  }

  override fun onCreate(): Boolean {
    val application = context?.applicationContext as? Application ?: return true
    application.registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
      override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
        if (activity is ComponentActivity) {
          activity.addOnNewIntentListener(Consumer { intent -> keep(intent) })
        }
      }
      override fun onActivityStarted(activity: Activity) {}
      override fun onActivityResumed(activity: Activity) {}
      override fun onActivityPaused(activity: Activity) {}
      override fun onActivityStopped(activity: Activity) {}
      override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
      override fun onActivityDestroyed(activity: Activity) {}
    })
    return true
  }

  override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor? = null
  override fun getType(uri: Uri): String? = null
  override fun insert(uri: Uri, values: ContentValues?): Uri? = null
  override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
  override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0
}
