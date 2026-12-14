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

    /**
     * The sync summary is authoritative when current, but may briefly lag a just-verified
     * settlement. Never let a stale lower summary hide a verified deposit already present
     * in the settlement feed. D1 guards prevent deposits exceeding collected COD.
     */
    fun resolveVerifiedCodDepositedTotal(
        authoritativeTotal: Double?,
        settlements: List<SettlementRecord>
    ): Double {
        val safeAuthoritative = authoritativeTotal
            ?.takeIf { it.isFinite() && it >= 0.0 }
            ?: 0.0
        return round2(max(safeAuthoritative, calculateVerifiedCodDeposits(settlements)))
    }

    /**
     * Resolve the cash still requiring Admin handover from the same balance that
     * the Worker uses to accept deposits. Pending handovers remain visible as
     * cash-in-hand until Admin verifies them; legacy Worker responses fall back
     * to collected minus verified deposits.
     */
    fun resolveCodCashInHand(
        codCollected: Double,
        codDeposited: Double,
        codPending: Double,
        authoritativeAvailableForDeposit: Double?
    ): Double {
        val available = authoritativeAvailableForDeposit
            ?.takeIf { it.isFinite() && it >= 0.0 }
        val pending = codPending.takeIf { it.isFinite() && it >= 0.0 } ?: 0.0
        if (available != null) return round2(available + pending)
        val collected = codCollected.takeIf { it.isFinite() && it >= 0.0 } ?: 0.0
        val deposited = codDeposited.takeIf { it.isFinite() && it >= 0.0 } ?: 0.0
        return round2((collected - deposited).coerceAtLeast(0.0))
    }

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
        deliveredOnly: Boolean = false,
        riderLat: Double? = null,
        riderLng: Double? = null
    ): TripEarningSummary {
        val targetOrders = if (deliveredOnly) {
            trip.orders.filter { it.status == "DELIVERED" }
        } else {
            trip.orders
        }
        val minimumPay = settings.riderMinTripEarning
            .takeIf { it.isFinite() && it > 0.0 }
            ?: settings.riderBaseFee.takeIf { it.isFinite() && it > 0.0 }
            ?: 20.0
        val perKmRate = settings.riderPerKmRate.takeIf { it.isFinite() && it >= 0.0 } ?: 0.0
        val includedKm = settings.riderBaseDistanceKm.takeIf { it.isFinite() && it >= 0.0 } ?: 2.0

        if (targetOrders.isEmpty()) {
            return TripEarningSummary(
                totalEarning = 0.0,
                totalDistanceKm = null,
                effectivePerKmRate = perKmRate,
                isDistanceBased = false,
                isLocked = false
            )
        }

        // Completed trips keep the exact per-order paise allocations saved by Worker.
        // Admin changes to today's rates must never rewrite historical Rider earnings.
        val hasLockedAllocations = targetOrders.all {
            it.riderEarning != null && it.riderEarning.isFinite() && it.riderEarning > 0.0
        }
        if (deliveredOnly && hasLockedAllocations) {
            val total = round2(targetOrders.sumOf { it.riderEarning ?: 0.0 })
            val distanceValues = targetOrders.mapNotNull { order ->
                order.distanceKm?.takeIf { it.isFinite() && it >= 0.0 }
            }
            return TripEarningSummary(
                totalEarning = total,
                totalDistanceKm = if (distanceValues.size == targetOrders.size) round2(distanceValues.sum()) else null,
                effectivePerKmRate = perKmRate,
                isDistanceBased = distanceValues.isNotEmpty() && perKmRate > 0.0,
                isLocked = true
            )
        }

        val validRiderLat = riderLat?.takeIf { it.isFinite() && it in -90.0..90.0 }
        val validRiderLng = riderLng?.takeIf { it.isFinite() && it in -180.0..180.0 }
        val allPickupTimesKnown = targetOrders.all { (it.pickupVerifiedAt ?: 0L) > 0L }

        val orderedOrders = if (allPickupTimesKnown) {
            targetOrders.sortedWith(
                compareBy<OrderRecord> { it.pickupVerifiedAt ?: Long.MAX_VALUE }
                    .thenBy { it.createdAt ?: Long.MAX_VALUE }
                    .thenBy { it.orderId }
            )
        } else {
            // Keep Stores already visited in their confirmed timestamp order. Estimate
            // only the remaining pickup stops from the Rider's fresh GPS location.
            val alreadyPicked = targetOrders
                .filter { (it.pickupVerifiedAt ?: 0L) > 0L }
                .sortedWith(
                    compareBy<OrderRecord> { it.pickupVerifiedAt ?: Long.MAX_VALUE }
                        .thenBy { it.createdAt ?: Long.MAX_VALUE }
                        .thenBy { it.orderId }
                )
            val remaining = targetOrders.filter { (it.pickupVerifiedAt ?: 0L) <= 0L }.toMutableList()
            val lastPickedStore = alreadyPicked.lastOrNull()?.let { stores[it.restaurantId] }
            var currentLat = validRiderLat
                ?: lastPickedStore?.lat?.takeIf { it.isFinite() && it in -90.0..90.0 }
            var currentLng = validRiderLng
                ?: lastPickedStore?.lng?.takeIf { it.isFinite() && it in -180.0..180.0 }
            val estimatedStops = mutableListOf<OrderRecord>()
            if (currentLat != null && currentLng != null) {
                while (remaining.isNotEmpty()) {
                    val next = remaining.minWithOrNull(
                        compareBy<OrderRecord> { order ->
                            val store = stores[order.restaurantId]
                            SecurityUtils.calculateDistanceKm(currentLat, currentLng, store?.lat, store?.lng)
                                ?: Double.MAX_VALUE
                        }.thenBy { it.createdAt ?: Long.MAX_VALUE }.thenBy { it.orderId }
                    ) ?: break
                    estimatedStops.add(next)
                    remaining.remove(next)
                    val store = stores[next.restaurantId]
                    val lat = store?.lat?.takeIf { it.isFinite() && it in -90.0..90.0 }
                    val lng = store?.lng?.takeIf { it.isFinite() && it in -180.0..180.0 }
                    if (lat != null && lng != null) {
                        currentLat = lat
                        currentLng = lng
                    }
                }
            }
            estimatedStops.addAll(remaining.sortedWith(
                compareBy<OrderRecord> { it.createdAt ?: Long.MAX_VALUE }.thenBy { it.orderId }
            ))
            alreadyPicked + estimatedStops
        }

        val destinationLat = trip.customerLat
            ?.takeIf { it.isFinite() && it in -90.0..90.0 }
            ?: orderedOrders.firstOrNull()?.customerLat?.takeIf { it.isFinite() && it in -90.0..90.0 }
        val destinationLng = trip.customerLng
            ?.takeIf { it.isFinite() && it in -180.0..180.0 }
            ?: orderedOrders.firstOrNull()?.customerLng?.takeIf { it.isFinite() && it in -180.0..180.0 }

        val legDistances = orderedOrders.mapIndexed { index, order ->
            val store = stores[order.restaurantId]
            val fromLat = store?.lat?.takeIf { it.isFinite() && it in -90.0..90.0 }
            val fromLng = store?.lng?.takeIf { it.isFinite() && it in -180.0..180.0 }
            val nextStore = orderedOrders.getOrNull(index + 1)?.let { stores[it.restaurantId] }
            val toLat = if (nextStore != null) {
                nextStore.lat?.takeIf { it.isFinite() && it in -90.0..90.0 }
            } else destinationLat
            val toLng = if (nextStore != null) {
                nextStore.lng?.takeIf { it.isFinite() && it in -180.0..180.0 }
            } else destinationLng
            SecurityUtils.calculateDistanceKm(fromLat, fromLng, toLat, toLng)
        }

        val allLegsValid = legDistances.isNotEmpty() && legDistances.all {
            it != null && it.isFinite() && it >= 0.0
        }
        val legacySavedDistances = targetOrders.map { order ->
            order.distanceKm?.takeIf { it.isFinite() && it >= 0.0 }
        }
        val allLegacyDistancesPresent = legacySavedDistances.isNotEmpty() &&
            legacySavedDistances.all { it != null }
        val multiplier = settings.distanceRoadMultiplier
            .takeIf { it.isFinite() && it in 0.1..5.0 } ?: 1.0
        val totalDistance = when {
            allLegsValid -> round2(legDistances.sumOf { it ?: 0.0 } * multiplier)
            // Older delivered records have per-order distance but no saved earning.
            // Treat those values as a legacy route estimate and still apply one trip minimum.
            allLegacyDistancesPresent -> round2(legacySavedDistances.sumOf { it ?: 0.0 })
            else -> null
        }
        val extraKm = if (totalDistance != null && settings.distanceEarningsEnabled && perKmRate > 0.0) {
            ceil((totalDistance - includedKm).coerceAtLeast(0.0))
        } else 0.0
        val totalEarning = round2(minimumPay + extraKm * perKmRate)

        return TripEarningSummary(
            totalEarning = totalEarning,
            totalDistanceKm = totalDistance,
            effectivePerKmRate = perKmRate,
            isDistanceBased = totalDistance != null && settings.distanceEarningsEnabled && perKmRate > 0.0,
            isLocked = false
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
            return "${formatRupees(minimumPay)} flat/trip"
        }
        val includedKm = settings.riderBaseDistanceKm.takeIf { it.isFinite() && it >= 0.0 } ?: 2.0
        return "${formatRupees(minimumPay)} min/trip • ${formatKm(includedKm)} included + ${formatRupees(settings.riderPerKmRate)}/started km"
    }

    fun formatTripBreakdown(summary: TripEarningSummary, settings: AdminSettings): String {
        val dist = summary.totalDistanceKm
        return if (dist != null) {
            "${formatKm(dist)} • ${formatRupees(summary.totalEarning)} total"
        } else {
            "Minimum trip fee (GPS unavailable)"
        }
    }
}
