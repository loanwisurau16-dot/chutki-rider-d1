package com.example.data

import java.util.Locale
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.round

object RiderEarningsCalculator {

    fun round2(value: Double): Double = round(value * 100.0) / 100.0

    /** Pending and Admin-approved payout requests both reserve earnings until paid or rejected. */
    fun calculateAvailablePayoutBalance(totalEarned: Double, payouts: List<RiderPayoutRecord>): Double {
        val safeEarned = totalEarned.takeIf { it.isFinite() }?.coerceAtLeast(0.0) ?: 0.0
        val reserved = payouts
            .filter { it.status.equals("PENDING", true) || it.status.equals("APPROVED", true) || it.status.equals("PAID", true) }
            .sumOf { it.amount.takeIf { amount -> amount.isFinite() }?.coerceAtLeast(0.0) ?: 0.0 }
        return round2((safeEarned - reserved).coerceAtLeast(0.0))
    }

    /** Backend marks verified COD remittances as VERIFIED; APPROVED is retained for legacy rows. */
    fun calculateVerifiedCodDeposits(settlements: List<SettlementRecord>): Double =
        round2(
            settlements.asSequence()
                .filter { it.status.equals("VERIFIED", true) || it.status.equals("APPROVED", true) }
                .sumOf { it.amount.takeIf { amount -> amount.isFinite() && amount > 0.0 } ?: 0.0 }
        )

    fun calculatePendingCodSettlements(settlements: List<SettlementRecord>): Double =
        round2(
            settlements.asSequence()
                .filter { it.status.equals("PENDING", true) }
                .sumOf { it.amount.takeIf { amount -> amount.isFinite() && amount > 0.0 } ?: 0.0 }
        )

    fun resolveOrderDistanceKm(
        order: OrderRecord,
        store: StoreInfo?,
        settings: AdminSettings
    ): Double? {
        val explicit = order.distanceKm
        if (explicit != null && explicit.isFinite() && explicit > 0.0) {
            // Keep full precision: the Worker rounds extra distance UP to a started kilometre.
            return explicit
        }
        val rawDist = SecurityUtils.calculateDistanceKm(
            store?.lat,
            store?.lng,
            order.customerLat,
            order.customerLng
        ) ?: return null
        if (!rawDist.isFinite() || rawDist <= 0.0) return null
        val multiplier = settings.distanceRoadMultiplier.coerceIn(0.1, 5.0)
        return rawDist * multiplier
    }

    fun calculateOrderEarning(
        order: OrderRecord,
        store: StoreInfo?,
        settings: AdminSettings
    ): OrderEarningBreakdown {
        val distanceKm = resolveOrderDistanceKm(order, store, settings)

        // The Worker is authoritative: minimum pay covers the included distance, then
        // every started extra kilometre is paid at the Admin-configured rate.
        val minimumPay = settings.riderMinTripEarning
            .takeIf { it.isFinite() && it > 0.0 }
            ?: settings.riderBaseFee.takeIf { it.isFinite() && it > 0.0 }
            ?: 20.0
        val perKmRate = settings.riderPerKmRate.takeIf { it.isFinite() && it >= 0.0 } ?: 0.0
        val includedKm = settings.riderBaseDistanceKm.takeIf { it.isFinite() && it >= 0.0 } ?: 2.0

        // Preserve the amount written by the Worker for completed orders; Admin changes
        // to future rates must not rewrite a rider's historical earnings.
        val lockedEarning = order.riderEarning
        if (lockedEarning != null && lockedEarning.isFinite() && lockedEarning > 0.0) {
            val lockedRate = order.riderPerKmRate?.takeIf { it.isFinite() && it >= 0.0 } ?: perKmRate
            return OrderEarningBreakdown(
                distanceKm = distanceKm,
                perKmRate = lockedRate,
                baseFee = minimumPay,
                totalEarning = round2(lockedEarning),
                isDistanceBased = distanceKm != null && lockedRate > 0.0,
                isLocked = true
            )
        }

        if (distanceKm != null) {
            val extraKm = if (settings.distanceEarningsEnabled && perKmRate > 0.0) {
                ceil((distanceKm - includedKm).coerceAtLeast(0.0))
            } else {
                0.0
            }
            val finalEarning = round2(minimumPay + extraKm * perKmRate)
            return OrderEarningBreakdown(
                distanceKm = distanceKm,
                perKmRate = perKmRate,
                baseFee = minimumPay,
                totalEarning = finalEarning,
                isDistanceBased = settings.distanceEarningsEnabled && perKmRate > 0.0,
                isLocked = false
            )
        }

        // Before coordinates are available this is only a UI estimate. The Worker rejects
        // delivery completion when required store/customer coordinates are missing.
        val fallback = order.deliveryCharge?.takeIf { it.isFinite() && it > 0.0 } ?: minimumPay
        return OrderEarningBreakdown(
            distanceKm = null,
            perKmRate = perKmRate,
            baseFee = fallback,
            totalEarning = round2(fallback),
            isDistanceBased = false,
            isLocked = false
        )
    }

    fun calculateTripEarning(
        trip: TripGroup,
        stores: Map<String, StoreInfo>,
        settings: AdminSettings,
        deliveredOnly: Boolean = false
    ): TripEarningSummary {
        val targetOrders = if (deliveredOnly) {
            trip.orders.filter { it.status == "DELIVERED" }
        } else {
            trip.orders
        }
        if (targetOrders.isEmpty()) {
            return TripEarningSummary(
                totalEarning = 0.0,
                totalDistanceKm = null,
                effectivePerKmRate = settings.riderPerKmRate,
                isDistanceBased = false,
                isLocked = false
            )
        }

        val breakdowns = targetOrders.map { order ->
            calculateOrderEarning(order, stores[order.restaurantId], settings)
        }
        val totalEarning = round2(breakdowns.sumOf { it.totalEarning })
        val distances = breakdowns.mapNotNull { it.distanceKm }
        val totalDistance = if (distances.isNotEmpty()) round2(distances.sum()) else null
        val isDistanceBased = breakdowns.any { it.isDistanceBased }
        val isLocked = breakdowns.all { it.isLocked }
        val effectiveRate = breakdowns.firstOrNull { it.perKmRate > 0.0 }?.perKmRate ?: settings.riderPerKmRate

        return TripEarningSummary(
            totalEarning = totalEarning,
            totalDistanceKm = totalDistance,
            effectivePerKmRate = effectiveRate,
            isDistanceBased = isDistanceBased,
            isLocked = isLocked
        )
    }

    fun formatRupees(amount: Double): String {
        val rounded = round2(amount)
        return if (abs(rounded - round(rounded)) < 0.005) {
            String.format(Locale.US, "₹%.0f", rounded)
        } else {
            String.format(Locale.US, "₹%.2f", rounded)
        }
    }

    fun formatKm(distanceKm: Double): String =
        String.format(Locale.US, "%.1f km", distanceKm)

    fun formatRateBadge(settings: AdminSettings): String {
        val minimumPay = settings.riderMinTripEarning
            .takeIf { it.isFinite() && it > 0.0 }
            ?: settings.riderBaseFee.takeIf { it.isFinite() && it > 0.0 }
            ?: 20.0
        if (!settings.distanceEarningsEnabled || settings.riderPerKmRate <= 0.0) {
            return "${formatRupees(minimumPay)} flat/order"
        }
        val includedKm = settings.riderBaseDistanceKm.takeIf { it.isFinite() && it >= 0.0 } ?: 2.0
        return "${formatRupees(minimumPay)} min • ${formatKm(includedKm)} included + ${formatRupees(settings.riderPerKmRate)}/started km"
    }

    fun formatTripBreakdown(summary: TripEarningSummary, settings: AdminSettings): String {
        val dist = summary.totalDistanceKm
        return if (dist != null) {
            "${formatKm(dist)} • ${formatRupees(summary.totalEarning)} total"
        } else {
            "Base fee (no GPS pin)"
        }
    }
}
