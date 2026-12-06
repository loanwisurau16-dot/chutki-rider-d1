package com.example.data

/**
 * UI-side second guard for the Store pickup code.
 * The Worker remains authoritative and only sends pickupOtp after checking the
 * assigned Rider, acceptance, Ready status, fresh GPS accuracy and Store geofence.
 */
object PickupCodeAccessPolicy {
    fun visibleCode(
        order: OrderRecord,
        isCurrentStore: Boolean,
        distanceToStoreKm: Double?
    ): String? {
        if (!isCurrentStore || order.riderAccepted != true) return null
        val isReady = order.readyForPickup || order.status.equals("READY_FOR_PICKUP", ignoreCase = true)
        if (!isReady) return null
        if (distanceToStoreKm == null || !distanceToStoreKm.isFinite() || distanceToStoreKm > 0.15) return null
        val code = order.pickupOtp?.trim().orEmpty()
        return code.takeIf { Regex("^\\d{4}$").matches(it) }
    }
}
