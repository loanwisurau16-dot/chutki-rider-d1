package com.example.data

import android.content.Context
import android.util.Log
import com.example.BuildConfig
import com.example.location.RiderMapsNavigator
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.sync.withLock
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

data class CloudflareUser(
    val uid: String,
    val email: String,
    val displayName: String = ""
)

data class RiderRegistrationResult(
    val user: CloudflareUser?,
    val requiresEmailVerification: Boolean = false,
    val verificationEmailSent: Boolean = false
)

private data class CloudflareSyncSnapshot(
    val riderProfile: RiderProfile = RiderProfile(),
    val stores: Map<String, StoreInfo> = emptyMap(),
    val adminSettings: AdminSettings = AdminSettings(),
    val assignedOrders: Map<String, OrderRecord> = emptyMap(),
    val ratings: List<RiderRating> = emptyList(),
    val feedbacks: List<FeedbackRecord> = emptyList(),
    val emergencies: List<EmergencyRequestRecord> = emptyList(),
    val settlements: List<SettlementRecord> = emptyList(),
    val payouts: List<RiderPayoutRecord> = emptyList(),
    val financialSummary: RiderFinancialSummary? = null,
    val profileLoadedForUid: String = ""
)

/**
 * Shared Cloudflare Workers + D1 Backend Repository.
 * Uses OkHttp HTTPS REST + Bearer JWT authentication and consolidated live edge polling
 * with instant post-mutation refresh across UI, Background Alerts Service, and GPS Service.
 */
class CloudflareFleetRepository(context: Context) {

    private val appContext = context.applicationContext
    private val authPrefs = AuthPrefsStore(appContext)
    private val engine = getSharedEngine(appContext, authPrefs)

    companion object {
        private const val TAG = "CloudflareFleetRepo"
        private const val SYNC_ACTIVE_INTERVAL_MS = 4_000L
        private const val SYNC_IDLE_INTERVAL_MS = 8_000L
        private const val PUBLIC_SETTINGS_INTERVAL_MS = 30_000L
        private val TERMINAL_ORDER_STATUSES = setOf(
            "DELIVERED", "COMPLETED", "CANCELLED", "CANCELED",
            "CANCELLED_BY_ADMIN", "CANCELED_BY_ADMIN", "REJECTED",
            "FAILED", "EXPIRED", "RETURNED"
        )
        private val JSON_MEDIA_TYPE = "application/json; charset=utf-8".toMediaType()
        private const val PLACEHOLDER_HOST = "chutki-rider-api.example.workers.dev"

        @Volatile
        private var sharedEngine: SharedSyncEngine? = null

        private fun getSharedEngine(context: Context, prefs: AuthPrefsStore): SharedSyncEngine {
            return sharedEngine ?: synchronized(this) {
                sharedEngine ?: SharedSyncEngine(context.applicationContext, prefs).also {
                    sharedEngine = it
                }
            }
        }

        fun resolveBaseUrl(): String {
            val raw = runCatching { BuildConfig.CLOUDFLARE_API_BASE_URL }.getOrDefault("").trim()
            val cleaned = raw.trimEnd('/')
            val isLocalDev = cleaned.startsWith("http://10.0.2.2:") ||
                cleaned.startsWith("http://127.0.0.1:") ||
                cleaned.startsWith("http://localhost:")
            return if (cleaned.startsWith("https://") || isLocalDev) {
                cleaned
            } else {
                ""
            }
        }

        fun isConfiguredBackendUrl(): Boolean {
            val url = resolveBaseUrl()
            return url.isNotBlank() && !url.contains(PLACEHOLDER_HOST, ignoreCase = true)
        }
    }

    private class SharedSyncEngine(
        private val context: Context,
        private val authPrefs: AuthPrefsStore
    ) {
        val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        val client: OkHttpClient = OkHttpClient.Builder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .retryOnConnectionFailure(true)
            .build()

        val authUser = MutableStateFlow<CloudflareUser?>(null)
        val authReady = MutableStateFlow(false)
        val backendConnected = MutableStateFlow(true)
        val snapshot = MutableStateFlow(CloudflareSyncSnapshot())

        @Volatile
        var currentToken: String = ""

        @Volatile
        private var initialized = false

        private var syncLoopJob: Job? = null
        private var publicSettingsJob: Job? = null
        private val riderSyncMutex = kotlinx.coroutines.sync.Mutex()
        private val sessionRefreshMutex = kotlinx.coroutines.sync.Mutex()

        fun ensureStarted() {
            if (initialized) return
            synchronized(this) {
                if (initialized) return
                initialized = true
                scope.launch {
                    val saved = runCatching { authPrefs.getCloudflareSession() }.getOrDefault(StoredCloudflareSession())
                    if (saved.isValid) {
                        currentToken = saved.token
                        authUser.value = CloudflareUser(
                            uid = saved.uid,
                            email = saved.email,
                            displayName = saved.displayName
                        )
                    } else {
                        currentToken = ""
                        authUser.value = null
                    }
                    authReady.value = true
                    startPublicSettingsPoller()
                    if (saved.isValid) {
                        startRiderSyncLoop(saved.uid)
                    }
                }
            }
        }

        fun setAuthenticatedSession(token: String, user: CloudflareUser) {
            currentToken = token.trim()
            authUser.value = user
            authReady.value = true
            scope.launch {
                runCatching {
                    authPrefs.saveCloudflareSession(token, user.uid, user.email, user.displayName)
                }
            }
            startRiderSyncLoop(user.uid)
        }

        fun clearSession() {
            currentToken = ""
            syncLoopJob?.cancel()
            syncLoopJob = null
            authUser.value = null
            snapshot.update { CloudflareSyncSnapshot(adminSettings = it.adminSettings) }
            scope.launch {
                runCatching { authPrefs.clearCloudflareSession() }
            }
        }

        fun triggerImmediateSync() {
            val uid = authUser.value?.uid ?: return
            scope.launch {
                fetchRiderSyncOnce(uid)
            }
        }

        private fun startPublicSettingsPoller() {
            publicSettingsJob?.cancel()
            publicSettingsJob = scope.launch {
                while (isActive) {
                    if (authUser.value == null) {
                        fetchPublicSettingsOnce()
                    }
                    delay(PUBLIC_SETTINGS_INTERVAL_MS)
                }
            }
        }

        private fun startRiderSyncLoop(uid: String) {
            syncLoopJob?.cancel()
            syncLoopJob = scope.launch {
                while (isActive && authUser.value?.uid == uid) {
                    fetchRiderSyncOnce(uid)
                    // Keep dispatch and trip changes responsive during active work.
                    // When there are no active assigned orders, reduce idle D1 polling by 50%.
                    val hasActiveAssignedOrder = snapshot.value.assignedOrders.values.any { order ->
                        order.status.trim().uppercase() !in TERMINAL_ORDER_STATUSES
                    }
                    delay(if (hasActiveAssignedOrder) SYNC_ACTIVE_INTERVAL_MS else SYNC_IDLE_INTERVAL_MS)
                }
            }
        }

        suspend fun fetchPublicSettingsOnce() {
            val baseUrl = resolveBaseUrl()
            if (baseUrl.isBlank()) {
                backendConnected.value = false
                return
            }
            val result = requestJson("GET", "/api/public-settings", body = null, requireAuth = false)
            result.onSuccess { root ->
                backendConnected.value = true
                val settingsObj = root.optJSONObject("settings") ?: root
                val agreementObj = root.optJSONObject("agreement")
                val parsed = parseAdminSettings(settingsObj, agreementObj)
                snapshot.update { it.copy(adminSettings = parsed) }
            }.onFailure {
                backendConnected.value = false
            }
        }

        suspend fun fetchRiderSyncOnce(uid: String) {
            // Scheduled polling and user-triggered refresh share one expensive D1 sync.
            // Skip a duplicate refresh instead of stacking concurrent full snapshots.
            if (!riderSyncMutex.tryLock()) return
            try {
                fetchRiderSyncLocked(uid)
            } finally {
                riderSyncMutex.unlock()
            }
        }

        suspend fun refreshRiderSync(uid: String): Boolean =
            riderSyncMutex.withLock { fetchRiderSyncLocked(uid) }

        private suspend fun fetchRiderSyncLocked(uid: String): Boolean {
            val result = requestJson("GET", "/api/rider/sync", body = null, requireAuth = true)
            result.onSuccess { root ->
                backendConnected.value = true
                val profileObj = root.optJSONObject("rider") ?: root.optJSONObject("profile")
                val storesObj = root.opt("stores")
                val settingsObj = root.optJSONObject("adminSettings") ?: root.optJSONObject("settings")
                val agreementObj = root.optJSONObject("agreement")
                val ordersRaw = root.opt("orders")
                val ratingsArr = root.optJSONArray("ratings")
                val feedbacksArr = root.optJSONArray("feedbacks")
                val emergenciesArr = root.optJSONArray("emergencies")
                val settlementsArr = root.optJSONArray("settlements")
                val payoutsArr = root.optJSONArray("payouts")
                val financialSummaryObj = root.optJSONObject("financialSummary")

                snapshot.update { prev ->
                    prev.copy(
                        riderProfile = if (profileObj != null) parseRiderProfile(uid, profileObj) else prev.riderProfile,
                        stores = if (storesObj != null) parseStores(storesObj) else prev.stores,
                        adminSettings = if (settingsObj != null || agreementObj != null) {
                            parseAdminSettings(settingsObj, agreementObj)
                        } else prev.adminSettings,
                        assignedOrders = if (ordersRaw != null) parseOrders(ordersRaw) else prev.assignedOrders,
                        ratings = if (ratingsArr != null) parseRatings(ratingsArr) else prev.ratings,
                        feedbacks = if (feedbacksArr != null) parseFeedbacks(feedbacksArr) else prev.feedbacks,
                        emergencies = if (emergenciesArr != null) parseEmergencies(emergenciesArr) else prev.emergencies,
                        settlements = if (settlementsArr != null) parseSettlements(settlementsArr) else prev.settlements,
                        payouts = if (payoutsArr != null) parsePayouts(payoutsArr) else prev.payouts,
                        financialSummary = financialSummaryObj?.let { summary ->
                            RiderFinancialSummary(
                                codCollected = summary.optLong("codCollectedPaise", 0L).coerceAtLeast(0L) / 100.0,
                                codDeposited = summary.optLong("codDepositedPaise", 0L).coerceAtLeast(0L) / 100.0,
                                codPendingSettlement = summary.optLong("codPendingPaise", 0L).coerceAtLeast(0L) / 100.0,
                                codAvailableForDeposit = if (summary.has("codAvailableForDepositPaise") && !summary.isNull("codAvailableForDepositPaise")) {
                                    summary.optLong("codAvailableForDepositPaise", 0L).coerceAtLeast(0L) / 100.0
                                } else null,
                                totalEarned = summary.optLong("totalEarnedPaise", 0L).coerceAtLeast(0L) / 100.0,
                                paidPayout = summary.optLong("paidPayoutPaise", 0L).coerceAtLeast(0L) / 100.0,
                                pendingPayout = summary.optLong("pendingPayoutPaise", 0L).coerceAtLeast(0L) / 100.0,
                                availablePayout = summary.optLong("availablePayoutPaise", 0L).coerceAtLeast(0L) / 100.0,
                                unreconciledDeliveredOrders = summary.optInt("unreconciledDeliveredOrders", 0).coerceAtLeast(0)
                            )
                        } ?: prev.financialSummary,
                        profileLoadedForUid = uid
                    )
                }
            }.onFailure { err ->
                if (err is UnauthorizedBackendException) {
                    clearSession()
                } else {
                    backendConnected.value = false
                }
            }
            return result.isSuccess
        }

        suspend fun requestJson(
            method: String,
            path: String,
            body: JSONObject? = null,
            requireAuth: Boolean = true,
            tokenOverride: String? = null
        ): Result<JSONObject> = withContext(Dispatchers.IO) {
            val baseUrl = resolveBaseUrl()
            if (baseUrl.isBlank() || !isConfiguredBackendUrl()) {
                return@withContext Result.failure(
                    IllegalStateException(
                        "Cloudflare API URL is not configured. Set CLOUDFLARE_API_BASE_URL in the AI Studio Secrets panel to your deployed Cloudflare Worker URL."
                    )
                )
            }
            val token = tokenOverride ?: currentToken
            val requestUid = if (requireAuth) authUser.value?.uid else null
            if (requireAuth && token.isBlank()) {
                return@withContext Result.failure(UnauthorizedBackendException("Not signed in to Cloudflare backend."))
            }

            val fullUrl = "$baseUrl${if (path.startsWith("/")) path else "/$path"}"
            val reqBuilder = Request.Builder()
                .url(fullUrl)
                .header("Accept", "application/json")

            if (token.isNotBlank()) {
                reqBuilder.header("Authorization", "Bearer $token")
            }

            val reqBody = body?.toString()?.toRequestBody(JSON_MEDIA_TYPE)
            when (method.uppercase()) {
                "GET" -> reqBuilder.get()
                "POST" -> reqBuilder.post(reqBody ?: "{}".toRequestBody(JSON_MEDIA_TYPE))
                "PUT" -> reqBuilder.put(reqBody ?: "{}".toRequestBody(JSON_MEDIA_TYPE))
                "PATCH" -> reqBuilder.patch(reqBody ?: "{}".toRequestBody(JSON_MEDIA_TYPE))
                "DELETE" -> if (reqBody != null) reqBuilder.delete(reqBody) else reqBuilder.delete()
                else -> reqBuilder.method(method.uppercase(), reqBody)
            }

            try {
                client.newCall(reqBuilder.build()).execute().use { response ->
                    val rawBody = response.body?.string().orEmpty()
                    val json = runCatching {
                        if (rawBody.trim().startsWith("{")) JSONObject(rawBody) else JSONObject()
                    }.getOrDefault(JSONObject())

                    if (response.code == 401) {
                        val msg = json.optString("message")
                            .ifBlank { json.optString("error") }
                            .ifBlank { "Session renewal required." }

                        // Automatically recover expired access tokens. The refresh endpoint
                        // verifies the signed old token and token_version, so password resets,
                        // explicit logout and Admin revocation still force a fresh sign-in.
                        if (requireAuth && tokenOverride == null &&
                            !path.equals("/api/auth/refresh", ignoreCase = true) && token.isNotBlank()
                        ) {
                            val refreshAttempt = runCatching {
                                sessionRefreshMutex.withLock {
                                    val latestToken = currentToken
                                    val latestUid = authUser.value?.uid
                                    if (latestToken.isBlank() || requestUid.isNullOrBlank() || latestUid != requestUid) {
                                        throw UnauthorizedBackendException("Rider session changed or was signed out.")
                                    }
                                    if (latestToken != token) {
                                        // A parallel request renewed the same Rider account.
                                        latestToken
                                    } else {
                                        val refreshJson = requestJson(
                                            method = "POST",
                                            path = "/api/auth/refresh",
                                            body = JSONObject(),
                                            requireAuth = true,
                                            tokenOverride = token
                                        ).getOrElse { throw it }
                                        val renewed = refreshJson.optString("token").trim()
                                        if (renewed.isBlank()) {
                                            throw IOException("Cloudflare did not return a renewed session token.")
                                        }
                                        val latestUser = authUser.value
                                        if (latestUser?.uid != requestUid || currentToken != token) {
                                            throw UnauthorizedBackendException("Rider session changed during renewal.")
                                        }
                                        currentToken = renewed
                                        authPrefs.saveCloudflareSession(
                                            renewed, latestUser.uid, latestUser.email, latestUser.displayName
                                        )
                                        renewed
                                    }
                                }
                            }

                            val renewedToken = refreshAttempt.getOrNull()
                            if (!renewedToken.isNullOrBlank()) {
                                return@withContext requestJson(
                                    method = method,
                                    path = path,
                                    body = body,
                                    requireAuth = requireAuth,
                                    tokenOverride = renewedToken
                                )
                            }
                            val refreshError = refreshAttempt.exceptionOrNull()
                            if (refreshError != null && refreshError !is UnauthorizedBackendException) {
                                // A temporary network/Worker failure must not erase a valid
                                // locally stored Rider session.
                                return@withContext Result.failure(refreshError)
                            }
                            if (refreshError is UnauthorizedBackendException) {
                                return@withContext Result.failure(
                                    UnauthorizedBackendException(
                                        refreshError.message ?: "Session revoked. Please sign in again."
                                    )
                                )
                            }
                        }
                        return@withContext Result.failure(UnauthorizedBackendException(msg))
                    }
                    if (!response.isSuccessful) {
                        val msg = json.optString("error")
                            .ifBlank { json.optString("message") }
                            .ifBlank { "Cloudflare API error (${response.code})" }
                        return@withContext Result.failure(IOException(msg))
                    }
                    backendConnected.value = true
                    Result.success(json)
                }
            } catch (e: Exception) {
                Log.w(TAG, "Cloudflare request failed [$method $path]: ${e.message}")
                Result.failure(e)
            }
        }
    }

    private class UnauthorizedBackendException(message: String) : IOException(message)

    fun warmUp() {
        engine.ensureStarted()
    }

    fun observeBackendConnected(): Flow<Boolean> {
        engine.ensureStarted()
        return engine.backendConnected
    }

    fun observeAuthState(): Flow<CloudflareUser?> {
        engine.ensureStarted()
        return combine(engine.authReady, engine.authUser) { ready, user -> ready to user }
            .filter { (ready, _) -> ready }
            .map { (_, user) -> user }
            .distinctUntilChanged()
    }

    suspend fun signIn(identifier: String, password: String): Result<CloudflareUser> {
        engine.ensureStarted()
        val payload = JSONObject()
            .put("identifier", identifier.trim())
            // Backward compatibility with the currently deployed Worker, which reads "email".
            .put("email", identifier.trim().lowercase())
            .put("password", password)
        return engine.requestJson("POST", "/api/auth/login", payload, requireAuth = false)
            .mapCatching { root ->
                val token = root.optString("token").trim()
                val userObj = root.optJSONObject("user") ?: root.optJSONObject("rider") ?: root
                if (userObj.optString("role") != "rider") {
                    throw IllegalStateException("This account is not a Rider account.")
                }
                val uid = userObj.optString("uid").ifBlank { userObj.optString("id") }
                if (token.isBlank() || uid.isBlank()) {
                    throw IllegalStateException("Invalid login response from Cloudflare Worker.")
                }
                val user = CloudflareUser(
                    uid = uid,
                    email = userObj.optString("email").ifBlank { identifier.trim() },
                    displayName = userObj.optString("name")
                )
                engine.setAuthenticatedSession(token, user)
                user
            }
            .recoverCatching { throw IllegalStateException(mapAuthError(it), it) }
    }

    suspend fun registerRider(
        name: String,
        email: String,
        phone: String,
        upiId: String,
        vehicle: String,
        password: String,
        acceptedSettings: AdminSettings
    ): Result<RiderRegistrationResult> {
        engine.ensureStarted()
        val cleanEmail = email.trim().lowercase()
        val cleanName = SecurityUtils.sanitizeText(name.trim())
        val cleanPhone = phone.filter { it.isDigit() }.takeLast(10)
        val cleanUpi = upiId.trim()
        val cleanVehicle = SecurityUtils.sanitizeText(vehicle.trim())
        val now = System.currentTimeMillis()
        val docHash = acceptedSettings.computeAgreementDocHash()

        val payload = JSONObject()
            .put("name", cleanName)
            .put("email", cleanEmail)
            .put("phone", cleanPhone)
            .put("upiId", cleanUpi)
            .put("vehicle", cleanVehicle)
            .put("password", password)
            .put("agreementAccepted", true)
            .put("privacyPolicyAccepted", true)
            .put("agreementAcceptedVersion", acceptedSettings.agreementVersion)
            .put("agreementAcceptedHash", docHash)
            .put("agreementAcceptedAt", now)

        return engine.requestJson("POST", "/api/auth/register", payload, requireAuth = false)
            .mapCatching { root ->
                if (root.optBoolean("requiresEmailVerification", false)) {
                    return@mapCatching RiderRegistrationResult(
                        user = null,
                        requiresEmailVerification = true,
                        verificationEmailSent = root.optBoolean("verificationEmailSent", false)
                    )
                }
                // Backward compatibility while an older Worker version may still be deployed.
                val token = root.optString("token").trim()
                val userObj = root.optJSONObject("user") ?: root.optJSONObject("rider") ?: root
                val uid = userObj.optString("uid").ifBlank { userObj.optString("id") }
                if (token.isBlank() || uid.isBlank()) {
                    throw IllegalStateException("Registration did not return a verification state or a valid session.")
                }
                val user = CloudflareUser(
                    uid = uid,
                    email = userObj.optString("email").ifBlank { cleanEmail },
                    displayName = userObj.optString("name").ifBlank { cleanName }
                )
                engine.setAuthenticatedSession(token, user)
                RiderRegistrationResult(user = user)
            }
            .recoverCatching { throw IllegalStateException(mapAuthError(it), it) }
    }

    suspend fun resendRiderVerificationEmail(email: String): Result<Boolean> {
        val payload = JSONObject().put("email", email.trim().lowercase())
        return engine.requestJson("POST", "/api/auth/rider/resend-verification", payload, requireAuth = false)
            .map { root -> root.optBoolean("sent", false) }
            .recoverCatching { throw IllegalStateException(mapAuthError(it), it) }
    }

    suspend fun verifyRiderEmail(email: String, code: String): Result<CloudflareUser> {
        val payload = JSONObject()
            .put("email", email.trim().lowercase())
            .put("code", code.trim())
        return engine.requestJson("POST", "/api/auth/rider/verify-email", payload, requireAuth = false)
            .mapCatching { root ->
                val token = root.optString("token").trim()
                val userObj = root.optJSONObject("user") ?: JSONObject()
                val uid = userObj.optString("uid").ifBlank { userObj.optString("id") }
                if (token.isBlank() || uid.isBlank() || userObj.optString("role") != "rider") {
                    throw IllegalStateException("Invalid email verification response from Cloudflare Worker.")
                }
                val user = CloudflareUser(
                    uid = uid,
                    email = userObj.optString("email").ifBlank { email.trim().lowercase() },
                    displayName = userObj.optString("name")
                )
                engine.setAuthenticatedSession(token, user)
                user
            }
            .recoverCatching { throw IllegalStateException(mapAuthError(it), it) }
    }

    suspend fun acceptLegalAgreements(uid: String, settings: AdminSettings): Result<Unit> {
        val now = System.currentTimeMillis()
        val payload = JSONObject()
            .put("uid", uid)
            .put("agreementVersion", settings.agreementVersion)
            .put("agreementHash", settings.computeAgreementDocHash())
            .put("agreementTitle", settings.agreementTitle)
            .put("privacyPolicyTitle", settings.privacyPolicyTitle)
            .put("acceptedAt", now)
        return engine.requestJson("POST", "/api/rider/agreements/accept", payload)
            .map {
                engine.triggerImmediateSync()
                Unit
            }
    }

    suspend fun sendPasswordResetEmail(email: String): Result<Unit> {
        val payload = JSONObject().put("email", email.trim())
        return engine.requestJson("POST", "/api/auth/forgot-password", payload, requireAuth = false)
            .map { Unit }
            .recoverCatching { throw IllegalStateException(mapAuthError(it), it) }
    }

    suspend fun signOut(uid: String?) {
        val token = engine.currentToken
        // Clear the local session immediately; token revocation is best-effort in the background.
        engine.clearSession()
        if (!uid.isNullOrBlank() && token.isNotBlank()) {
            engine.scope.launch {
                runCatching {
                    engine.requestJson(
                        "POST",
                        "/api/auth/logout",
                        JSONObject().put("uid", uid),
                        requireAuth = true,
                        tokenOverride = token
                    )
                }
            }
        }
    }

    private fun mapAuthError(t: Throwable): String {
        val raw = t.message.orEmpty()
        val lower = raw.lowercase()
        if (lower.contains("cloudflare_api_base_url") || lower.contains("not configured")) {
            return raw
        }
        if (lower.contains("timeout") || lower.contains("unable to resolve host") || lower.contains("failed to connect")) {
            return "Unable to reach Cloudflare backend. Check your internet connection and CLOUDFLARE_API_BASE_URL."
        }
        if (lower.contains("email") &&
            (lower.contains("already") || lower.contains("exists") || lower.contains("duplicate") ||
                lower.contains("registered") || lower.contains("unique"))
        ) {
            return "This email already has a Chutki account. Sign in instead; use Reset Password if the old password does not work."
        }
        if (lower.contains("phone") || lower.contains("mobile")) {
            return "This mobile number is already linked to an account. Sign in with the registered email."
        }
        if (lower.contains("already") || lower.contains("exists") || lower.contains("duplicate") || lower.contains("registered")) {
            return "This account is already registered. Switch to Sign In."
        }
        if (lower.contains("invalid") || lower.contains("incorrect") || lower.contains("unauthorized") || lower.contains("password")) {
            return raw.ifBlank { "Incorrect email or password. Please check your credentials." }
        }
        return raw.ifBlank { "Authentication failed on Cloudflare backend." }
    }

    fun observeRiderProfile(uid: String): Flow<RiderProfile> {
        engine.ensureStarted()
        return engine.snapshot
            .map { snap ->
                if (snap.profileLoadedForUid == uid) snap.riderProfile else null
            }
            .distinctUntilChanged()
            .let { flow ->
                kotlinx.coroutines.flow.flow {
                    flow.collect { profile ->
                        if (profile != null) emit(profile)
                    }
                }
            }
    }

    fun observeStores(): Flow<Map<String, StoreInfo>> {
        engine.ensureStarted()
        return engine.snapshot.map { it.stores }.distinctUntilChanged()
    }

    fun observeAdminSettings(): Flow<AdminSettings> {
        engine.ensureStarted()
        return engine.snapshot.map { it.adminSettings }.distinctUntilChanged()
    }

    fun observeRiderRatings(uid: String): Flow<List<RiderRating>> {
        engine.ensureStarted()
        return engine.snapshot.map { it.ratings }.distinctUntilChanged()
    }

    fun observeFeedbacks(uid: String): Flow<List<FeedbackRecord>> {
        engine.ensureStarted()
        return engine.snapshot.map { it.feedbacks }.distinctUntilChanged()
    }

    fun observeEmergencyRequests(uid: String): Flow<List<EmergencyRequestRecord>> {
        engine.ensureStarted()
        return engine.snapshot.map { it.emergencies }.distinctUntilChanged()
    }

    /** Force a fresh D1-backed snapshot before a Rider trip transition. */
    suspend fun refreshAssignedOrders(uid: String): Map<String, OrderRecord>? {
        engine.ensureStarted()
        return if (engine.refreshRiderSync(uid)) engine.snapshot.value.assignedOrders else null
    }

    fun observeAssignedOrders(uid: String): Flow<Map<String, OrderRecord>> {
        engine.ensureStarted()
        return engine.snapshot.map { it.assignedOrders }.distinctUntilChanged()
    }

    fun observeAllSettlements(): Flow<List<SettlementRecord>> {
        engine.ensureStarted()
        return engine.snapshot.map { it.settlements }.distinctUntilChanged()
    }

    fun observeRiderPayouts(uid: String): Flow<List<RiderPayoutRecord>> {
        engine.ensureStarted()
        return engine.snapshot.map { it.payouts }.distinctUntilChanged()
    }

    fun observeRiderFinancialSummary(): Flow<RiderFinancialSummary?> {
        engine.ensureStarted()
        return engine.snapshot.map { it.financialSummary }.distinctUntilChanged()
    }

    /** Wait for a fresh D1-backed Rider sync before enabling COD handover actions. */
    suspend fun refreshRiderFinancialSummary(uid: String): RiderFinancialSummary? {
        engine.ensureStarted()
        return if (engine.refreshRiderSync(uid)) engine.snapshot.value.financialSummary else null
    }

    suspend fun updateRiderOnline(uid: String, online: Boolean, shiftStartedAtMs: Long = 0L) {
        val now = System.currentTimeMillis()
        val payload = JSONObject()
            .put("uid", uid)
            .put("online", online)
            .put("shiftStartedAt", if (online) now else 0L)
            .put("previousShiftStartedAt", shiftStartedAtMs)
            .put("timestamp", now)
        engine.requestJson("POST", "/api/rider/status", payload).getOrThrow()
        engine.triggerImmediateSync()
    }

    suspend fun submitRiderKyc(
        uid: String,
        licenseNumber: String,
        vehicleRegNumber: String,
        idLast4: String,
        emergencyContactName: String,
        emergencyContactPhone: String,
        idDocumentPhoto: String,
        selfiePhoto: String
    ) {
        val payload = JSONObject()
            .put("uid", uid)
            .put("licenseNumber", SecurityUtils.sanitizeText(licenseNumber.trim().uppercase()))
            .put("vehicleRegNumber", SecurityUtils.sanitizeText(vehicleRegNumber.trim().uppercase()))
            .put("idLast4", idLast4.filter { it.isDigit() }.takeLast(4))
            .put("emergencyContactName", SecurityUtils.sanitizeText(emergencyContactName.trim()))
            .put("emergencyContactPhone", emergencyContactPhone.filter { it.isDigit() }.takeLast(10))
            .put("idDocumentPhoto", idDocumentPhoto)
            .put("selfiePhoto", selfiePhoto)
            .put("submittedAt", System.currentTimeMillis())
        engine.requestJson("POST", "/api/rider/kyc", payload).getOrThrow()
        engine.triggerImmediateSync()
    }

    suspend fun updateRiderLocation(
        uid: String,
        lat: Double,
        lng: Double,
        accuracy: Int?,
        online: Boolean,
        speedKmh: Int? = null,
        bearing: Int? = null,
        batteryPct: Int? = null
    ): Boolean {
        val payload = JSONObject()
            .put("latitude", lat)
            .put("longitude", lng)
        if (accuracy != null) payload.put("accuracy", accuracy)
        val result = engine.requestJson("POST", "/api/rider/location", payload)
        engine.backendConnected.value = result.isSuccess
        return result.isSuccess
    }

    suspend fun updateOrderLocationAndTrail(
        orderId: String,
        lat: Double,
        lng: Double,
        accuracy: Int?,
        saveTrail: Boolean
    ): Boolean {
        val payload = JSONObject()
            .put("lat", lat)
            .put("lng", lng)
            .put("saveTrail", saveTrail)
            .put("timestamp", System.currentTimeMillis())
        if (accuracy != null) payload.put("accuracy", accuracy)
        val encodedId = URLEncoder.encode(orderId, "UTF-8")
        val result = engine.requestJson("POST", "/api/orders/$encodedId/location", payload)
        if (result.isFailure) engine.backendConnected.value = false
        return result.isSuccess
    }

    suspend fun updateRiderProfile(uid: String, name: String, phone: String, upiId: String, vehicle: String) {
        val payload = JSONObject()
            .put("uid", uid)
            .put("name", SecurityUtils.sanitizeText(name.trim()))
            .put("phone", phone.filter { it.isDigit() }.takeLast(10))
            .put("upiId", upiId.trim())
            .put("vehicle", SecurityUtils.sanitizeText(vehicle.trim()))
        engine.requestJson("PUT", "/api/rider/profile", payload).getOrThrow()
        engine.triggerImmediateSync()
    }

    suspend fun acceptOrders(orderIds: List<String>) {
        val payload = JSONObject()
            .put("order_ids", JSONArray(orderIds))
            .put("acceptedAt", System.currentTimeMillis())
        engine.requestJson("POST", "/api/rider/accept-orders", payload).getOrThrow()
        engine.triggerImmediateSync()
    }

    suspend fun passTripToNextNearestRider(
        orders: List<OrderRecord>,
        currentUid: String,
        riderName: String,
        riderPhone: String,
        reason: String,
        stores: Map<String, StoreInfo>,
        fallbackLat: Double?,
        fallbackLng: Double?
    ): String? {
        val orderIds = orders.map { it.orderId }.filter { it.isNotBlank() }
        val payload = JSONObject()
            .put("order_ids", JSONArray(orderIds))
            .put("riderUid", currentUid)
            .put("riderName", SecurityUtils.sanitizeText(riderName.trim()))
            .put("riderPhone", riderPhone.filter { it.isDigit() }.takeLast(10))
            .put("reason", SecurityUtils.sanitizeText(reason.trim()))
        if (fallbackLat != null && fallbackLng != null) {
            payload.put("fallbackLat", fallbackLat).put("fallbackLng", fallbackLng)
        }
        val res = engine.requestJson("POST", "/api/rider/pass-orders", payload).getOrThrow()
        engine.triggerImmediateSync()
        val nextUid = res.strOrNull("reassignedTo")
        return when {
            nextUid != null -> nextUid
            res.optBoolean("reassigned", false) -> "REASSIGNED"
            else -> null
        }
    }

    suspend fun verifyAndLockPickup(
        order: OrderRecord,
        uid: String,
        lat: Double?,
        lng: Double?,
        accuracy: Int?,
        pickupCode: String
    ) {
        val resolvedCode = pickupCode.trim()
        require(Regex("^\\d{4}$").matches(resolvedCode)) {
            "Enter the 4-digit code provided by Store staff."
        }
        val payload = JSONObject()
            .put("order_id", order.orderId)
            .put("pickup_code", resolvedCode)
        if (lat != null && lng != null) {
            payload.put("latitude", lat)
            payload.put("longitude", lng)
            if (accuracy != null) payload.put("accuracy", accuracy)
        }
        engine.requestJson("POST", "/api/rider/verify-pickup", payload).getOrThrow()
        engine.triggerImmediateSync()
    }

    suspend fun startDoorstepInTransit(orderIds: List<String>, lat: Double?, lng: Double?) {
        val payload = JSONObject()
            .put("order_ids", JSONArray(orderIds))
            .put("timestamp", System.currentTimeMillis())
        if (lat != null && lng != null) {
            payload.put("lat", lat)
            payload.put("lng", lng)
        }
        engine.requestJson("POST", "/api/rider/start-transit", payload).getOrThrow()
        engine.triggerImmediateSync()
    }

    suspend fun completeDelivery(
        orderIds: List<String>,
        uid: String,
        deliveryPin: String,
        deliveryProofPhoto: String? = null
    ): JSONObject {
        // The Worker derives earnings from verified D1 store/customer coordinates.
        // Client-supplied earnings are deliberately not trusted or submitted.
        val payload = JSONObject()
            .put("order_ids", JSONArray(orderIds))
            .put("riderUid", uid)
            .put("delivery_pin", deliveryPin)
            .put("deliveredAt", System.currentTimeMillis())
        if (!deliveryProofPhoto.isNullOrBlank()) {
            payload.put("delivery_proof_photo", deliveryProofPhoto)
        }
        val result = engine.requestJson("POST", "/api/rider/complete-orders", payload).getOrThrow()
        engine.triggerImmediateSync()
        return result
    }

    suspend fun submitEmergencyRequest(
        orders: List<OrderRecord>,
        uid: String,
        riderName: String,
        riderPhone: String,
        reason: String,
        description: String,
        isPostPickup: Boolean,
        recentCount24h: Int
    ) {
        val orderIds = orders.map { it.orderId }.filter { it.isNotBlank() }
        val payload = JSONObject()
            .put("orderIds", JSONArray(orderIds))
            .put("riderId", uid)
            .put("riderName", SecurityUtils.sanitizeText(riderName.trim()))
            .put("riderPhone", riderPhone.filter { it.isDigit() }.takeLast(10))
            .put("reason", SecurityUtils.sanitizeText(reason.trim()))
            .put("description", SecurityUtils.sanitizeText(description.trim()))
            .put("isPostPickup", isPostPickup)
            .put("recentCount24h", recentCount24h)
            .put("createdAt", System.currentTimeMillis())
        engine.requestJson("POST", "/api/emergencies", payload).getOrThrow()
        engine.triggerImmediateSync()
    }

    suspend fun submitPayoutRequest(
        uid: String,
        riderName: String,
        riderPhone: String,
        upiId: String,
        amount: Double
    ) {
        require(amount.isFinite() && amount > 0.0) { "Payout amount must be positive and valid." }
        val payload = JSONObject()
            .put("riderUpiId", upiId.trim())
            .put("amount_paise", Math.round(amount * 100.0))
            .put("rider_note", "Rider payout request")
        engine.requestJson("POST", "/api/rider/payouts", payload).getOrThrow()
        engine.triggerImmediateSync()
    }

    suspend fun submitCodSettlement(
        uid: String,
        riderName: String,
        amount: Double,
        mode: String,
        utr: String
    ) {
        require(amount.isFinite() && amount > 0.0) { "COD settlement amount must be positive and valid." }
        val isUpi = mode.equals("UPI", ignoreCase = true)
        val reference = if (isUpi) {
            utr.trim().filter { it.isDigit() }.also {
                require(it.matches(Regex("^\\d{12}$"))) { "Enter a valid 12-digit UPI UTR." }
            }
        } else {
            "CASH-" + java.util.UUID.randomUUID().toString().replace("-", "").take(16)
        }
        val payload = JSONObject()
            .put("amount_paise", Math.round(amount * 100.0))
            .put("payment_reference", reference)
            .put("rider_note", if (isUpi) "UPI_TRANSFER" else "PHYSICAL_CASH_HANDOVER")
        engine.requestJson("POST", "/api/rider/cod-settlements", payload).getOrThrow()
        engine.triggerImmediateSync()
    }

    suspend fun submitFeedback(
        uid: String,
        riderName: String,
        riderPhone: String,
        subject: String,
        message: String
    ) {
        val payload = JSONObject()
            .put("role", "RIDER")
            .put("uid", uid)
            .put("name", riderName.ifBlank { "Rider" })
            .put("phone", riderPhone)
            .put("subject", SecurityUtils.sanitizeText(subject.trim()))
            .put("message", SecurityUtils.sanitizeText(message.trim()))
            .put("createdAt", System.currentTimeMillis())
        engine.requestJson("POST", "/api/feedbacks", payload).getOrThrow()
        engine.triggerImmediateSync()
    }

    fun logSecurityEvent(
        uid: String?,
        orderId: String,
        eventType: String,
        attemptedAction: String,
        result: String = "BLOCKED"
    ) {
        if (uid.isNullOrBlank()) return
        val payload = JSONObject()
            .put("orderId", orderId.ifBlank { "UNKNOWN" })
            .put("riderId", uid)
            .put("eventType", eventType)
            .put("attemptedAction", SecurityUtils.sanitizeText(attemptedAction))
            .put("timestamp", System.currentTimeMillis())
            .put("result", result)
        engine.scope.launch {
            runCatching { engine.requestJson("POST", "/api/security-logs", payload) }
        }
    }
}

private fun parseRiderProfile(uid: String, obj: JSONObject): RiderProfile {
    val kycObj = obj.optJSONObject("kyc") ?: JSONObject()
    val rawKycStatus = kycObj.optString("kycStatus")
        .ifBlank { kycObj.optString("status") }
        .ifBlank { obj.optString("kycStatus") }
        .ifBlank { obj.optString("kyc_status") }
        .ifBlank { "NOT_SUBMITTED" }
    val kyc = RiderKycInfo(
        licenseNumber = kycObj.optString("licenseNumber"),
        vehicleRegNumber = kycObj.optString("vehicleRegNumber"),
        idLast4 = kycObj.optString("idLast4"),
        emergencyContactName = kycObj.optString("emergencyContactName"),
        emergencyContactPhone = kycObj.optString("emergencyContactPhone"),
        kycStatus = normalizeRiderKycStatus(rawKycStatus),
        kycNote = kycObj.optString("kycNote").ifBlank { obj.optString("kycNote") },
        idDocumentPhoto = kycObj.optString("idDocumentPhoto"),
        selfiePhoto = kycObj.optString("selfiePhoto"),
        submittedAt = kycObj.optLong("submittedAt", 0L)
    )
    return RiderProfile(
        uid = obj.optString("uid").ifBlank { uid },
        name = obj.optString("name"),
        email = obj.optString("email"),
        phone = obj.optString("phone"),
        upiId = obj.optString("upiId"),
        vehicle = obj.optString("vehicle"),
        approved = obj.boolOrDefault("approved", false),
        online = obj.boolOrDefault("online", false),
        suspended = obj.boolOrDefault("suspended", false),
        adminNote = obj.optString("adminNote"),
        ratingAvg = obj.dblOrNull("ratingAvg") ?: 5.0,
        ratingCount = obj.optInt("ratingCount", 0),
        lat = obj.dblOrNull("lat"),
        lng = obj.dblOrNull("lng"),
        accuracy = obj.intOrNull("accuracy"),
        lastSeen = obj.optLong("lastSeen", 0L),
        shiftStartedAt = obj.optLong("shiftStartedAt", 0L),
        agreementAccepted = obj.boolOrDefault("agreementAccepted", false),
        privacyPolicyAccepted = obj.boolOrDefault("privacyPolicyAccepted", false),
        agreementAcceptedVersion = obj.optString("agreementAcceptedVersion"),
        agreementAcceptedHash = obj.optString("agreementAcceptedHash"),
        agreementAcceptedAt = obj.optLong("agreementAcceptedAt", 0L),
        kyc = kyc
    )
}

private fun parseStores(raw: Any): Map<String, StoreInfo> {
    val map = mutableMapOf<String, StoreInfo>()
    fun parseOne(id: String, obj: JSONObject) {
        val linkCoords = RiderMapsNavigator.extractLatLngFromLocationLink(
            obj.strOrNull("locationLink")
                ?: obj.strOrNull("mapLink")
                ?: obj.strOrNull("googleMapsLink")
        )
        val lat = obj.dblOrNull("lat") ?: obj.dblOrNull("latitude") ?: obj.dblOrNull("storeLat") ?: linkCoords?.first
        val lng = obj.dblOrNull("lng") ?: obj.dblOrNull("lon") ?: obj.dblOrNull("longitude") ?: obj.dblOrNull("storeLng") ?: linkCoords?.second
        map[id] = StoreInfo(
            id = id,
            name = obj.optString("name").ifBlank { "Store" },
            address = obj.optString("address").ifBlank { "Gossaigaon Bazar" },
            phone = obj.optString("phone"),
            lat = lat,
            lng = lng
        )
    }
    when (raw) {
        is JSONArray -> {
            for (i in 0 until raw.length()) {
                val obj = raw.optJSONObject(i) ?: continue
                val id = obj.optString("id").ifBlank { obj.optString("restaurantId") }
                if (id.isNotBlank()) parseOne(id, obj)
            }
        }
        is JSONObject -> {
            raw.keys().forEach { key ->
                val obj = raw.optJSONObject(key) ?: return@forEach
                parseOne(key, obj)
            }
        }
    }
    return map
}

private fun parseAdminSettings(settingsObj: JSONObject?, agreementObj: JSONObject?): AdminSettings {
    fun pickString(vararg keys: String): String? {
        for (k in keys) {
            agreementObj?.strOrNull(k)?.let { return it }
            settingsObj?.optJSONObject("legalDocuments")?.strOrNull(k)?.let { return it }
            settingsObj?.strOrNull(k)?.let { return it }
        }
        return null
    }
    val baseFee = settingsObj?.dblOrNull("riderBaseFee")?.takeIf { it > 0 }
        ?: settingsObj?.dblOrNull("deliveryCharge")?.takeIf { it > 0 }
        ?: 25.0
    val perKmRate = listOf("riderPerKmRate", "perKmRate", "kmRate")
        .firstNotNullOfOrNull { k -> settingsObj?.dblOrNull(k)?.takeIf { it >= 0.0 } } ?: 10.0

    return AdminSettings(
        upiId = settingsObj?.strOrNull("upiId")?.takeIf { it.isNotBlank() } ?: "",
        riderBaseFee = baseFee,
        distanceEarningsEnabled = settingsObj?.boolOrDefault("distanceEarningsEnabled", true) ?: true,
        riderPerKmRate = perKmRate,
        riderDistanceBasePay = settingsObj?.dblOrNull("riderDistanceBasePay") ?: 0.0,
        riderBaseDistanceKm = settingsObj?.dblOrNull("riderBaseDistanceKm") ?: 0.0,
        riderMinTripEarning = settingsObj?.dblOrNull("riderMinTripEarning") ?: 0.0,
        distanceRoadMultiplier = (settingsObj?.dblOrNull("distanceRoadMultiplier") ?: 1.0).coerceIn(0.1, 5.0),
        maxRiderCashLimit = settingsObj?.dblOrNull("maxRiderCashLimit")?.takeIf { it > 0 } ?: 3000.0,
        riderAcceptTimeoutSec = settingsObj?.intOrNull("riderAcceptTimeoutSec")?.takeIf { it >= 15 } ?: 45,
        minRiderPayout = settingsObj?.dblOrNull("minRiderPayout")?.takeIf { it >= 1 } ?: 10.0,
        maxRiderPayout = settingsObj?.dblOrNull("maxRiderPayout")?.takeIf { it >= 10 } ?: 10000.0,
        minRiderCodDeposit = settingsObj?.dblOrNull("minRiderCodDeposit")?.takeIf { it >= 1 } ?: 10.0,
        maxRiderCodDeposit = settingsObj?.dblOrNull("maxRiderCodDeposit")?.takeIf { it >= 10 } ?: 25000.0,
        allowRiderPassTrip = settingsObj?.boolOrDefault("allowRiderPassTrip", true) ?: true,
        allowRiderSos = settingsObj?.boolOrDefault("allowRiderSos", true) ?: true,
        riderAnnouncement = settingsObj?.optString("riderAnnouncement").orEmpty(),
        supportPhone = settingsObj?.optString("supportPhone").orEmpty(),
        supportWhatsapp = settingsObj?.optString("supportWhatsapp").orEmpty(),
        supportHours = settingsObj?.optString("supportHours").orEmpty(),
        agreementVersion = pickString("agreementVersion", "version") ?: LegalDocumentDefaults.DEFAULT_VERSION,
        agreementTitle = pickString("agreementTitle", "title") ?: LegalDocumentDefaults.DEFAULT_AGREEMENT_TITLE,
        agreementContent = pickString("agreementContent", "riderAgreement", "content") ?: LegalDocumentDefaults.DEFAULT_AGREEMENT_TEXT,
        privacyPolicyTitle = pickString("privacyPolicyTitle", "privacyTitle") ?: LegalDocumentDefaults.DEFAULT_PRIVACY_TITLE,
        privacyPolicyContent = pickString("privacyPolicyContent", "privacyPolicy") ?: LegalDocumentDefaults.DEFAULT_PRIVACY_TEXT,
        agreementUrl = pickString("agreementUrl", "termsUrl").orEmpty(),
        privacyPolicyUrl = pickString("privacyPolicyUrl", "privacyUrl").orEmpty(),
        agreementUpdatedAt = agreementObj?.optLong("updatedAt", 0L) ?: settingsObj?.optLong("agreementUpdatedAt", 0L) ?: 0L,
        requireAgreementAcceptance = agreementObj?.boolOrDefault("requireAgreementAcceptance", true)
            ?: settingsObj?.boolOrDefault("requireAgreementAcceptance", true) ?: true,
        dailyTripTarget = (settingsObj?.intOrNull("dailyTripTarget") ?: 10).coerceAtLeast(0),
        dailyBonusAmount = (settingsObj?.dblOrNull("dailyBonusAmount") ?: 100.0).coerceAtLeast(0.0),
        requireDeliveryPhoto = settingsObj?.boolOrDefault("requireDeliveryPhoto", false) ?: false,
        maintenanceMode = settingsObj?.boolOrDefault("maintenanceMode", false) ?: false,
        maintenanceMessage = settingsObj?.optString("maintenanceMessage").orEmpty()
    )
}

private fun parseOrders(raw: Any): Map<String, OrderRecord> {
    val map = mutableMapOf<String, OrderRecord>()
    fun parseOne(id: String, obj: JSONObject) {
        val itemsList = mutableListOf<OrderItem>()
        val itemsArr = obj.optJSONArray("items")
        if (itemsArr != null) {
            for (i in 0 until itemsArr.length()) {
                val itObj = itemsArr.optJSONObject(i) ?: continue
                itemsList.add(
                    OrderItem(
                        name = itObj.optString("name").ifBlank {
                            itObj.optString("product_name").ifBlank {
                                itObj.optString("productName").ifBlank { "Item" }
                            }
                        },
                        qty = itObj.optInt("qty", itObj.optInt("quantity", 1)).coerceAtLeast(1)
                    )
                )
            }
        }
        val rejectedSet = mutableSetOf<String>()
        val rejObj = obj.optJSONObject("rejectedByRiders")
        if (rejObj != null) {
            rejObj.keys().forEach { k ->
                if (rejObj.boolOrDefault(k, false)) rejectedSet.add(k)
            }
        }
        val rawStatus = obj.optString("status").ifBlank { "PENDING" }.uppercase()
        val locationLink = obj.strOrNull("locationLink")
            ?: obj.strOrNull("mapLink")
            ?: obj.strOrNull("googleMapsLink")
            ?: ""
        val linkCoords = RiderMapsNavigator.extractLatLngFromLocationLink(locationLink)
        val cLat = obj.dblOrNull("customerLat") ?: obj.dblOrNull("deliveryLat") ?: obj.dblOrNull("lat") ?: linkCoords?.first
        val cLng = obj.dblOrNull("customerLng") ?: obj.dblOrNull("deliveryLng") ?: obj.dblOrNull("lng") ?: linkCoords?.second

        map[id] = OrderRecord(
            orderId = id,
            batchGroupId = obj.optString("batchGroupId"),
            customerUid = obj.optString("customerUid"),
            restaurantId = obj.optString("restaurantId"),
            phone = obj.optString("phone"),
            address = obj.optString("address").ifBlank { "Gossaigaon" },
            customerLat = cLat,
            customerLng = cLng,
            locationLink = locationLink,
            paymentMode = obj.optString("paymentMode").ifBlank { "COD" }.uppercase(),
            paymentStatus = obj.optString("paymentStatus").uppercase(),
            status = rawStatus,
            readyForPickup = obj.boolOrDefault("readyForPickup", false),
            readyForPickupAt = obj.longOrNull("readyForPickupAt"),
            totalAmount = obj.dblOrNull("totalAmount") ?: 0.0,
            deliveryCharge = obj.dblOrNull("deliveryCharge"),
            distanceKm = obj.dblOrNull("distanceKm"),
            riderPerKmRate = obj.dblOrNull("riderPerKmRate"),
            riderEarning = obj.dblOrNull("riderEarning"),
            deliveryUid = obj.strOrNull("deliveryUid"),
            assignedRiderId = obj.strOrNull("assignedRiderId"),
            riderAccepted = if (obj.has("riderAccepted") && !obj.isNull("riderAccepted")) obj.boolOrDefault("riderAccepted", false) else null,
            riderAcceptedAt = obj.longOrNull("riderAcceptedAt"),
            assignedAt = resolveAssignmentStartedAtMs(
                explicitAssignedAtMs = obj.longOrNull("assignedAt"),
                dispatchUpdatedAtMs = obj.longOrNull("updatedAt"),
                createdAtMs = obj.longOrNull("createdAt")
            ),
            createdAt = obj.longOrNull("createdAt"),
            updatedAt = obj.longOrNull("updatedAt"),
            deliveredAt = obj.longOrNull("deliveredAt") ?: obj.longOrNull("updatedAt").takeIf { rawStatus == "DELIVERED" },
            pickupOtp = obj.strOrNull("pickupOtp") ?: obj.strOrNull("pickupCode"),
            pickupOtpHash = obj.strOrNull("pickupOtpHash"),
            pickupVerified = obj.boolOrDefault("pickupVerified", false),
            pickupVerifiedAt = obj.longOrNull("pickupVerifiedAt"),
            outForDeliveryAt = obj.longOrNull("outForDeliveryAt") ?: obj.longOrNull("updatedAt").takeIf { rawStatus == "OUT_FOR_DELIVERY" },
            cancellationLocked = obj.boolOrDefault("cancellationLocked", false),
            deliveryOtp = obj.strOrNull("deliveryOtp"),
            deliveryOtpHash = obj.strOrNull("deliveryOtpHash"),
            deliveryOtpExpiresAt = obj.longOrNull("deliveryOtpExpiresAt"),
            deliveryProofPhoto = obj.optString("deliveryProofPhoto"),
            emergencyAlert = obj.boolOrDefault("emergencyAlert", false),
            emergencyDetails = obj.optString("emergencyDetails"),
            cancellationRequested = obj.boolOrDefault("cancellationRequested", false),
            cancellationReason = obj.optString("cancellationReason"),
            lastLocationUpdate = obj.longOrNull("lastLocationUpdate"),
            riderLat = obj.dblOrNull("riderLat"),
            riderLng = obj.dblOrNull("riderLng"),
            rejectedByRiders = rejectedSet,
            items = itemsList
        )
    }
    when (raw) {
        is JSONArray -> {
            for (i in 0 until raw.length()) {
                val obj = raw.optJSONObject(i) ?: continue
                val id = obj.optString("orderId").ifBlank { obj.optString("id") }
                if (id.isNotBlank()) parseOne(id, obj)
            }
        }
        is JSONObject -> {
            raw.keys().forEach { key ->
                val obj = raw.optJSONObject(key) ?: return@forEach
                parseOne(key, obj)
            }
        }
    }
    return map
}

private fun parseRatings(arr: JSONArray): List<RiderRating> =
    (0 until arr.length()).mapNotNull { i ->
        val obj = arr.optJSONObject(i) ?: return@mapNotNull null
        RiderRating(
            id = obj.optString("id").ifBlank { "rating_$i" },
            customerName = obj.optString("customerName").ifBlank { "Customer" },
            rating = obj.optInt("rating", 5).coerceIn(1, 5),
            comment = obj.optString("comment"),
            createdAt = obj.optLong("createdAt", 0L)
        )
    }.sortedByDescending { it.createdAt }

private fun parseFeedbacks(arr: JSONArray): List<FeedbackRecord> =
    (0 until arr.length()).mapNotNull { i ->
        val obj = arr.optJSONObject(i) ?: return@mapNotNull null
        FeedbackRecord(
            id = obj.optString("id").ifBlank { "fb_$i" },
            uid = obj.optString("uid"),
            role = obj.optString("role").ifBlank { "RIDER" },
            name = obj.optString("name"),
            phone = obj.optString("phone"),
            subject = obj.optString("subject").ifBlank { "General Query" },
            message = obj.optString("message"),
            status = obj.optString("status").ifBlank { "OPEN" }.uppercase(),
            adminReply = obj.optString("adminReply"),
            createdAt = obj.optLong("createdAt", 0L)
        )
    }.sortedByDescending { it.createdAt }

private fun parseEmergencies(arr: JSONArray): List<EmergencyRequestRecord> =
    (0 until arr.length()).mapNotNull { i ->
        val obj = arr.optJSONObject(i) ?: return@mapNotNull null
        EmergencyRequestRecord(
            id = obj.optString("id").ifBlank { "em_$i" },
            orderId = obj.optString("orderId"),
            riderId = obj.optString("riderId"),
            reason = obj.optString("reason"),
            description = obj.optString("description"),
            status = obj.optString("status").ifBlank { "PENDING" }.uppercase(),
            createdAt = obj.optLong("createdAt", 0L)
        )
    }.sortedByDescending { it.createdAt }

private fun parseSettlements(arr: JSONArray): List<SettlementRecord> =
    (0 until arr.length()).mapNotNull { i ->
        val obj = arr.optJSONObject(i) ?: return@mapNotNull null
        SettlementRecord(
            id = obj.optString("id").ifBlank { "settle_$i" },
            riderUid = obj.optString("riderUid"),
            riderName = obj.optString("riderName"),
            amount = obj.dblOrNull("amount") ?: 0.0,
            mode = obj.optString("mode").ifBlank { "UPI" }.uppercase(),
            utr = obj.optString("utr"),
            status = obj.optString("status").ifBlank { "PENDING" }.uppercase(),
            createdAt = obj.optLong("createdAt", 0L)
        )
    }.sortedByDescending { it.createdAt }

private fun parsePayouts(arr: JSONArray): List<RiderPayoutRecord> =
    (0 until arr.length()).mapNotNull { i ->
        val obj = arr.optJSONObject(i) ?: return@mapNotNull null
        RiderPayoutRecord(
            id = obj.optString("id").ifBlank { "payout_$i" },
            riderUid = obj.optString("riderUid"),
            riderName = obj.optString("riderName"),
            riderPhone = obj.optString("riderPhone"),
            riderUpiId = obj.optString("riderUpiId"),
            amount = obj.dblOrNull("amount") ?: 0.0,
            status = obj.optString("status").ifBlank { "PENDING" }.uppercase(),
            adminRef = obj.optString("adminRef"),
            createdAt = obj.optLong("createdAt", 0L)
        )
    }.sortedByDescending { it.createdAt }

private fun JSONObject.strOrNull(key: String): String? =
    if (has(key) && !isNull(key)) optString(key).trim().takeIf { it.isNotBlank() } else null

private fun JSONObject.dblOrNull(key: String): Double? {
    if (!has(key) || isNull(key)) return null
    val v = opt(key) ?: return null
    return when (v) {
        is Number -> v.toDouble()
        is String -> v.trim().toDoubleOrNull()
        else -> null
    }
}

private fun JSONObject.longOrNull(key: String): Long? {
    if (!has(key) || isNull(key)) return null
    val v = opt(key) ?: return null
    return when (v) {
        is Number -> v.toLong()
        is String -> v.trim().toLongOrNull()
        else -> null
    }
}

private fun JSONObject.intOrNull(key: String): Int? = longOrNull(key)?.toInt()

private fun JSONObject.boolOrDefault(key: String, default: Boolean): Boolean {
    if (!has(key) || isNull(key)) return default
    val v = opt(key) ?: return default
    return when (v) {
        is Boolean -> v
        is Number -> v.toInt() != 0
        is String -> v.equals("true", ignoreCase = true) || v == "1"
        else -> default
    }
}
