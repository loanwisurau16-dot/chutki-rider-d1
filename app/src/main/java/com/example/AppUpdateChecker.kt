package com.example

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.util.Log
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * Checks a public JSON update manifest and offers the user a direct APK download.
 * Download/install is delegated to Android's browser/package installer; no silent install.
 */
object AppUpdateChecker {
    private const val TAG = "ChutkiAppUpdate"
    private const val CONNECT_TIMEOUT_MS = 5_000
    private const val READ_TIMEOUT_MS = 5_000

    fun checkForUpdate(activity: Activity, manifestUrl: String) {
        Thread {
            var connection: HttpURLConnection? = null
            try {
                val separator = if (manifestUrl.contains("?")) "&" else "?"
                val url = URL(manifestUrl + separator + "ts=" + System.currentTimeMillis())
                connection = (url.openConnection() as HttpURLConnection).apply {
                    requestMethod = "GET"
                    connectTimeout = CONNECT_TIMEOUT_MS
                    readTimeout = READ_TIMEOUT_MS
                    instanceFollowRedirects = true
                    useCaches = false
                    setRequestProperty("Accept", "application/json")
                    setRequestProperty("Cache-Control", "no-cache")
                }
                if (connection.responseCode !in 200..299) return@Thread

                val body = connection.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
                val manifest = JSONObject(body)
                val downloadUrl = manifest.optString("downloadUrl").trim()
                val remotePackage = manifest.optString("packageName").trim()
                if (downloadUrl.isBlank() || !downloadUrl.startsWith("https://")) return@Thread
                if (remotePackage.isNotBlank() && remotePackage != activity.packageName) return@Thread

                @Suppress("DEPRECATION")
                val packageInfo = activity.packageManager.getPackageInfo(activity.packageName, 0)
                val installedVersionCode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    packageInfo.longVersionCode
                } else {
                    @Suppress("DEPRECATION")
                    packageInfo.versionCode.toLong()
                }
                val latestVersionCode = manifest.optLong("versionCode", 0L)
                if (latestVersionCode <= installedVersionCode) return@Thread

                val versionName = manifest.optString("versionName", "Latest version")
                val releaseNotes = manifest.optString("releaseNotes", "").trim()
                val forceUpdate = manifest.optBoolean("forceUpdate", false)
                val message = buildString {
                    append("A new version (").append(versionName).append(") is available.")
                    if (releaseNotes.isNotBlank()) append("\n\n").append(releaseNotes)
                    append("\n\nDownload and install the update to continue using the latest app.")
                }

                activity.runOnUiThread {
                    if (activity.isFinishing || (Build.VERSION.SDK_INT >= 17 && activity.isDestroyed)) return@runOnUiThread
                    val dialog = AlertDialog.Builder(activity)
                        .setTitle(if (forceUpdate) "Update required" else "Update available")
                        .setMessage(message)
                        .setPositiveButton("Download update") { _, _ ->
                            try {
                                activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(downloadUrl)))
                            } catch (error: Exception) {
                                Log.e(TAG, "Unable to open APK download link", error)
                            }
                        }
                    if (!forceUpdate) {
                        dialog.setNegativeButton("Later", null)
                    }
                    dialog.setCancelable(!forceUpdate)
                    dialog.show()
                }
            } catch (error: Exception) {
                // Update checks must never block app startup or sign-in when offline.
                Log.w(TAG, "Update check skipped", error)
            } finally {
                connection?.disconnect()
            }
        }.start()
    }
}
