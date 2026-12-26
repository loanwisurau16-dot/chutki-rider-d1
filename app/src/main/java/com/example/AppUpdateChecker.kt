package com.example

import android.app.Activity
import android.app.AlertDialog
import android.app.ProgressDialog
import android.content.Context
import android.content.Intent
import android.content.SharedPreferences
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import android.widget.Toast
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference

object AppUpdateChecker {
    private const val TAG = "ChutkiRiderUpdate"
    private const val UPDATE_HOST = "chutki-api.nurhussainpramanik15.workers.dev"
    private const val MANIFEST_URL = "https://$UPDATE_HOST/api/app-updates/rider/manifest"
    private const val APK_URL = "https://$UPDATE_HOST/api/app-updates/rider/download"
    private const val PREFS = "chutki_rider_update"
    private const val PENDING = "pending_apk"
    private const val MIME = "application/vnd.android.package-archive"
    private const val MAX_BYTES = 100L * 1024L * 1024L
    private val checking = AtomicBoolean(false)
    private val downloading = AtomicBoolean(false)
    private val promptedVersion = AtomicLong(0L)

    fun checkForUpdate(activity: Activity, manifestUrl: String) {
        if (manifestUrl != MANIFEST_URL || !checking.compareAndSet(false, true)) return
        Thread {
            try {
                val manifest = JSONObject(readManifest())
                val downloadUrl = manifest.optString("downloadUrl").trim()
                if (!isTrustedDownloadUrl(downloadUrl) ||
                    manifest.optString("packageName") != activity.packageName) return@Thread
                val latest = manifest.optLong("versionCode", 0L)
                val installed = installedVersion(activity)
                if (latest <= installed || latest <= 0L || promptedVersion.get() == latest) return@Thread

                val versionName = manifest.optString("versionName", "Latest version")
                val notes = manifest.optString("releaseNotes", "").trim()
                val force = manifest.optBoolean("forceUpdate", false)
                val message = "A new version ($versionName) is available." +
                    (if (notes.isBlank()) "" else "\n\n$notes") +
                    "\n\nThe APK will download inside Chutki Rider. Android will ask you to confirm installation."

                activity.runOnUiThread {
                    if (!alive(activity) || promptedVersion.get() == latest) return@runOnUiThread
                    promptedVersion.set(latest)
                    val builder = AlertDialog.Builder(activity)
                        .setTitle(if (force) "Update required" else "Update available")
                        .setMessage(message)
                        .setPositiveButton("Download update") { _, _ ->
                            downloadAndInstall(activity, downloadUrl, latest, manifest.optString("apkSha256", ""))
                        }
                    if (!force) {
                        builder.setNegativeButton("Later") { _, _ ->
                            // Allow the same release to be offered again after the user defers it.
                            promptedVersion.compareAndSet(latest, 0L)
                        }
                    }
                    builder.setCancelable(!force)
                    val dialog = builder.create()
                    dialog.setOnCancelListener {
                        // Back/outside dismissal must not permanently hide this release.
                        promptedVersion.compareAndSet(latest, 0L)
                    }
                    dialog.show()
                }
            } catch (error: Exception) {
                Log.w(TAG, "Update check skipped; app startup continues", error)
            } finally {
                checking.set(false)
            }
        }.start()
    }

    fun resumePendingInstall(activity: Activity) {
        val prefs = activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val path = prefs.getString(PENDING, null) ?: return
        val apk = File(path)
        if (!apk.isFile || apk.length() <= 0L) {
            prefs.edit().remove(PENDING).apply()
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()) return
        launchInstaller(activity, apk)
    }

    private fun downloadAndInstall(activity: Activity, url: String, version: Long, expectedSha: String) {
        if (!isTrustedDownloadUrl(url) || !downloading.compareAndSet(false, true)) return
        val progress = ProgressDialog(activity).apply {
            setTitle("Chutki Rider update")
            setMessage("Downloading APK securely inside the app…")
            setIndeterminate(true)
            setCancelable(false)
        }
        val active = AtomicReference<HttpURLConnection?>(null)
        progress.setButton(ProgressDialog.BUTTON_NEGATIVE, "Cancel") { _, _ ->
            active.get()?.disconnect()
        }
        progress.show()

        Thread {
            val dir = File(activity.cacheDir, "updates")
            val part = File(dir, "Chutki-Rider.apk.part")
            val apk = File(dir, "Chutki-Rider.apk")
            var connection: HttpURLConnection? = null
            try {
                if (!dir.exists() && !dir.mkdirs()) error("Could not create update cache.")
                part.delete()
                connection = openFollowingRedirects(url)
                active.set(connection)
                val code = connection.responseCode
                if (code !in 200..299) error("Update server returned HTTP $code.")
                val contentLength = connection.contentLengthLong
                if (contentLength > MAX_BYTES) error("APK is larger than expected.")
                val digest = MessageDigest.getInstance("SHA-256")
                var downloaded = 0L
                connection.inputStream.use { input ->
                    FileOutputStream(part).use { output ->
                        val buffer = ByteArray(64 * 1024)
                        while (true) {
                            val count = input.read(buffer)
                            if (count < 0) break
                            downloaded += count
                            if (downloaded > MAX_BYTES) error("APK is larger than expected.")
                            output.write(buffer, 0, count)
                            digest.update(buffer, 0, count)
                        }
                        output.fd.sync()
                    }
                }
                if (downloaded <= 0L) error("Downloaded APK is empty.")
                val actualSha = digest.digest().joinToString("") { "%02x".format(it.toInt() and 0xff) }
                val expected = expectedSha.removePrefix("sha256:").trim()
                if (expected.isNotBlank() && !actualSha.equals(expected, true)) {
                    error("APK checksum verification failed.")
                }
                @Suppress("DEPRECATION")
                val archive = activity.packageManager.getPackageArchiveInfo(part.absolutePath, 0)
                    ?: error("Downloaded file is not a valid APK.")
                if (archive.packageName != activity.packageName) error("APK package does not match this app.")
                val archiveVersion = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    archive.longVersionCode
                } else {
                    @Suppress("DEPRECATION")
                    archive.versionCode.toLong()
                }
                if (archiveVersion != version) error("APK version does not match update manifest.")
                apk.delete()
                if (!part.renameTo(apk)) error("Could not prepare APK for installation.")
                activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
                    .putString(PENDING, apk.absolutePath).apply()
                activity.runOnUiThread {
                    if (progress.isShowing) progress.dismiss()
                    if (alive(activity)) {
                        Toast.makeText(activity, "Update downloaded. Opening Android installer…", Toast.LENGTH_SHORT).show()
                        installOrRequestPermission(activity, apk)
                    }
                }
            } catch (error: Exception) {
                part.delete()
                // A failed download must make the same version eligible for another prompt.
                promptedVersion.compareAndSet(version, 0L)
                Log.e(TAG, "Rider update download failed", error)
                activity.runOnUiThread {
                    if (progress.isShowing) progress.dismiss()
                    if (alive(activity)) AlertDialog.Builder(activity)
                        .setTitle("Update download failed")
                        .setMessage(error.message ?: "Check your connection and retry.")
                        .setPositiveButton("OK", null).show()
                }
            } finally {
                connection?.disconnect()
                active.set(null)
                downloading.set(false)
            }
        }.start()
    }

    private fun readManifest(): String {
        val connection = openFollowingRedirects(MANIFEST_URL)
        try {
            if (connection.responseCode !in 200..299) error("Update manifest is unavailable.")
            val output = StringBuilder()
            connection.inputStream.use { input ->
                val buffer = ByteArray(4096)
                var total = 0
                while (true) {
                    val count = input.read(buffer)
                    if (count < 0) break
                    total += count
                    if (total > 65536) error("Update manifest is too large.")
                    output.append(String(buffer, 0, count, Charsets.UTF_8))
                }
            }
            return output.toString()
        } finally {
            connection.disconnect()
        }
    }

    private fun openFollowingRedirects(value: String): HttpURLConnection {
        var current = URL(value)
        for (attempt in 0..5) {
            val host = current.host.lowercase(Locale.ROOT)
            if (current.protocol != "https" || current.userInfo != null ||
                (current.port != -1 && current.port != 443) ||
                host !in setOf(UPDATE_HOST)) {
                throw IOException("Update server redirected to an untrusted host.")
            }
            val connection = (current.openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 15_000
                readTimeout = 60_000
                instanceFollowRedirects = false
                useCaches = false
                setRequestProperty("Cache-Control", "no-cache")
            }
            val code = connection.responseCode
            if (code in listOf(301, 302, 303, 307, 308)) {
                val location = connection.getHeaderField("Location")
                connection.disconnect()
                if (location == null || attempt == 5) error("Invalid or excessive update redirects.")
                current = URL(current, location)
            } else return connection
        }
        error("Could not connect to update server.")
    }

    private fun isTrustedDownloadUrl(value: String): Boolean = runCatching {
        val url = URL(value)
        url.protocol == "https" && url.host == UPDATE_HOST && url.port == -1 &&
            url.userInfo == null && url.path == "/api/app-updates/rider/download" &&
            url.query == null && url.ref == null
    }.getOrDefault(false)

    private fun installedVersion(activity: Activity): Long {
        @Suppress("DEPRECATION")
        val info = activity.packageManager.getPackageInfo(activity.packageName, 0)
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) info.longVersionCode else info.versionCode.toLong()
    }

    private fun installOrRequestPermission(activity: Activity, apk: File) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
            !activity.packageManager.canRequestPackageInstalls()) {
            AlertDialog.Builder(activity)
                .setTitle("Allow Chutki Rider updates")
                .setMessage("Allow Chutki Rider to install updates in Android settings, then return to the app.")
                .setPositiveButton("Open settings") { _, _ ->
                    try {
                        activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                            Uri.parse("package:${activity.packageName}")))
                    } catch (error: Exception) {
                        Log.e(TAG, "Could not open install permission settings", error)
                        Toast.makeText(activity, "Enable Install unknown apps for Chutki Rider.", Toast.LENGTH_LONG).show()
                    }
                }
                .setNegativeButton("Later", null)
                .show()
        } else launchInstaller(activity, apk)
    }

    private fun launchInstaller(activity: Activity, apk: File) {
        try {
            val uri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", apk)
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, MIME)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            activity.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().remove(PENDING).apply()
            activity.startActivity(intent)
        } catch (error: Exception) {
            Log.e(TAG, "Could not open Android package installer", error)
            Toast.makeText(activity, "Could not open Android installer. Retry the update.", Toast.LENGTH_LONG).show()
        }
    }

    private fun alive(activity: Activity): Boolean =
        !activity.isFinishing && (Build.VERSION.SDK_INT < 17 || !activity.isDestroyed)
}
