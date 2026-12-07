# Add project specific ProGuard rules here.
# You can control the set of applied configuration files using the
# proguardFiles setting in build.gradle.
#
# For more details, see
#   http://developer.android.com/guide/developing/tools/proguard.html

# If your project uses WebView with JS, uncomment the following
# and specify the fully qualified class name to the JavaScript interface
# class:
#-keepclassmembers class fqcn.of.javascript.interface.for.webview {
#   public *;
#}

# Uncomment this to preserve the line number information for
# debugging stack traces.
#-keepattributes SourceFile,LineNumberTable

# If you keep the line number information, uncomment this to
# hide the original source file name.
#-renamesourcefileattribute SourceFile

# moku: Jackson reads and writes this plugin's models by reflection (PendingNotification's
# getters, the schedule (de)serializers named in annotations). A release build of the app
# shrinks with R8, which stripped them: get_pending failed with "No serializer found for
# class app.tauri.notification.PendingNotification". Keep the plugin's classes whole.
-keep class app.tauri.notification.** { *; }
