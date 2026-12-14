package com.example

import com.example.data.AdminSettings
import com.example.data.OrderRecord
import com.example.data.RiderEarningsCalculator
import com.example.data.RiderPayoutRecord
import com.example.data.SettlementRecord
import com.example.data.StoreInfo
import com.example.data.TripGroup
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.ceil

class RiderEarningsCalculatorTest {

    private val gossaigaonStore = StoreInfo(
        id = "store_1",
        name = "Gossaigaon Bazar Mart",
        lat = 26.4524,
        lng = 89.9723
    )

    @Test
    fun `pending and approved payouts both reserve rider earnings until paid or rejected`() {
        val payouts = listOf(
            RiderPayoutRecord(id = "p1", amount = 200.0, status = "PENDING"),
            RiderPayoutRecord(id = "p2", amount = 300.0, status = "APPROVED"),
            RiderPayoutRecord(id = "p3", amount = 150.0, status = "PAID"),
            RiderPayoutRecord(id = "p4", amount = 100.0, status = "REJECTED")
        )
        assertEquals(350.0, RiderEarningsCalculator.calculateAvailablePayoutBalance(1000.0, payouts), 0.001)
    }

    @Test
    fun `earning scales dynamically with store-to-customer distance and admin per-km rate`() {
        val order = OrderRecord(
            orderId = "ord_1",
            restaurantId = "store_1",
            customerLat = 26.4794, // ~3.0 km north of store
            customerLng = 89.9723,
            deliveryCharge = 25.0
        )

        val settingsAt10 = AdminSettings(riderBaseFee = 20.0, riderMinTripEarning = 20.0, riderPerKmRate = 10.0)
        val breakdown10 = RiderEarningsCalculator.calculateOrderEarning(order, gossaigaonStore, settingsAt10)
        assertTrue(breakdown10.isDistanceBased)
        assertFalse(breakdown10.isLocked)
        assertNotNull(breakdown10.distanceKm)
        assertEquals(3.0, breakdown10.distanceKm!!, 0.05)
        val startedExtraKm = ceil(
            (breakdown10.distanceKm!! - settingsAt10.riderBaseDistanceKm).coerceAtLeast(0.0)
        )
        assertEquals(20.0 + startedExtraKm * 10.0, breakdown10.totalEarning, 0.001)

        // Admin increases per-km rate from ₹10 to ₹15 -> earning updates immediately
        val settingsAt15 = AdminSettings(riderBaseFee = 20.0, riderMinTripEarning = 20.0, riderPerKmRate = 15.0)
        val breakdown15 = RiderEarningsCalculator.calculateOrderEarning(order, gossaigaonStore, settingsAt15)
        assertTrue(breakdown15.isDistanceBased)
        assertEquals(20.0 + startedExtraKm * 15.0, breakdown15.totalEarning, 0.001)
    }

    @Test
    fun `explicit order distanceKm overrides GPS coordinates`() {
        val order = OrderRecord(
            orderId = "ord_2",
            restaurantId = "store_1",
            distanceKm = 4.5,
            customerLat = 26.4530,
            customerLng = 89.9723
        )
        val settings = AdminSettings(riderBaseFee = 20.0, riderMinTripEarning = 20.0, riderPerKmRate = 12.0)
        val breakdown = RiderEarningsCalculator.calculateOrderEarning(order, gossaigaonStore, settings)
        assertEquals(4.5, breakdown.distanceKm!!, 0.001)
        assertEquals(56.0, breakdown.totalEarning, 0.001)
    }

    @Test
    fun `optional admin base pay, included km, and minimum floor work accurately`() {
        val order = OrderRecord(orderId = "ord_3", distanceKm = 5.0)
        val settings = AdminSettings(
            riderPerKmRate = 10.0,
            riderDistanceBasePay = 20.0,
            riderBaseDistanceKm = 2.0,
            riderMinTripEarning = 25.0
        )
        // Backend formula: ₹25 minimum covers 2 km; 3 started extra km × ₹10 = ₹55.
        val breakdown = RiderEarningsCalculator.calculateOrderEarning(order, null, settings)
        assertEquals(55.0, breakdown.totalEarning, 0.001)

        // Short 0.5 km trip enforces minimum floor ₹25
        val shortOrder = OrderRecord(orderId = "ord_4", distanceKm = 0.5)
        val shortBreakdown = RiderEarningsCalculator.calculateOrderEarning(shortOrder, null, settings)
        assertEquals(25.0, shortBreakdown.totalEarning, 0.001)
    }

    @Test
    fun `locked riderEarning on completed order is preserved when admin changes rate later`() {
        val deliveredOrder = OrderRecord(
            orderId = "ord_5",
            status = "DELIVERED",
            distanceKm = 3.5,
            riderPerKmRate = 10.0,
            riderEarning = 35.0
        )
        val newAdminSettings = AdminSettings(riderPerKmRate = 20.0)
        val breakdown = RiderEarningsCalculator.calculateOrderEarning(deliveredOrder, null, newAdminSettings)
        assertTrue(breakdown.isLocked)
        assertEquals(35.0, breakdown.totalEarning, 0.001)
        assertEquals(10.0, breakdown.perKmRate, 0.001)
    }

    @Test
    fun `missing GPS coordinates or zero per-km rate falls back to deliveryCharge or riderBaseFee`() {
        val noGpsOrder = OrderRecord(orderId = "ord_6", deliveryCharge = 30.0)
        val breakdown = RiderEarningsCalculator.calculateOrderEarning(noGpsOrder, null, AdminSettings(riderPerKmRate = 10.0))
        assertFalse(breakdown.isDistanceBased)
        assertNull(breakdown.distanceKm)
        assertEquals(30.0, breakdown.totalEarning, 0.001)

        val zeroRateOrder = OrderRecord(orderId = "ord_7", distanceKm = 4.0)
        val fallbackBreakdown = RiderEarningsCalculator.calculateOrderEarning(
            zeroRateOrder,
            null,
            AdminSettings(riderPerKmRate = 0.0, riderBaseFee = 25.0, riderMinTripEarning = 25.0)
        )
        assertFalse(fallbackBreakdown.isDistanceBased)
        assertEquals(25.0, fallbackBreakdown.totalEarning, 0.001)
    }

    @Test
    fun `multi-store checkout charges one minimum and follows pickup route`() {
        val firstStore = StoreInfo(id = "store_1", name = "Store 1", lat = 26.0, lng = 90.01)
        val secondStore = StoreInfo(id = "store_2", name = "Store 2", lat = 26.0, lng = 90.03)
        val first = OrderRecord(
            orderId = "o1", batchGroupId = "trip_1", restaurantId = "store_1",
            customerLat = 26.0, customerLng = 90.0,
            status = "PICKED_UP", pickupVerifiedAt = 1_000L
        )
        val second = OrderRecord(
            orderId = "o2", batchGroupId = "trip_1", restaurantId = "store_2",
            customerLat = 26.0, customerLng = 90.0,
            status = "PICKED_UP", pickupVerifiedAt = 2_000L
        )
        val trip = TripGroup(
            tripId = "trip_1",
            customerUid = "c1",
            phone = "9876543210",
            address = "Station Road",
            customerLat = 26.0,
            customerLng = 90.0,
            locationLink = "",
            paymentMode = "COD",
            paymentStatus = "COD",
            emergencyAlert = false,
            emergencyDetails = "",
            assignedAt = 1000L,
            orders = listOf(second, first)
        )
        val settings = AdminSettings(
            riderMinTripEarning = 20.0,
            riderBaseDistanceKm = 2.0,
            riderPerKmRate = 6.0
        )
        val summary = RiderEarningsCalculator.calculateTripEarning(
            trip = trip,
            stores = mapOf("store_1" to firstStore, "store_2" to secondStore),
            settings = settings
        )
        assertTrue(summary.totalDistanceKm!! in 4.9..5.1)
        assertEquals(38.0, summary.totalEarning, 0.001)
        assertEquals("5.0 km • ₹38 total", RiderEarningsCalculator.formatTripBreakdown(summary, settings))
    }

    @Test
    fun `legacy delivered checkout uses saved per-order distances with one trip minimum`() {
        val first = OrderRecord(orderId = "legacy_1", status = "DELIVERED", distanceKm = 1.0)
        val second = OrderRecord(orderId = "legacy_2", status = "DELIVERED", distanceKm = 1.0)
        val trip = TripGroup(
            tripId = "legacy_trip", customerUid = "c1", phone = "", address = "",
            customerLat = null, customerLng = null, locationLink = "",
            paymentMode = "COD", paymentStatus = "COD", emergencyAlert = false,
            emergencyDetails = "", assignedAt = 1L, orders = listOf(first, second)
        )
        val summary = RiderEarningsCalculator.calculateTripEarning(
            trip, emptyMap(),
            AdminSettings(riderMinTripEarning = 20.0, riderBaseDistanceKm = 2.0, riderPerKmRate = 6.0),
            deliveredOnly = true
        )
        assertEquals(2.0, summary.totalDistanceKm!!, 0.001)
        assertEquals(20.0, summary.totalEarning, 0.001)
        assertFalse(summary.isLocked)
    }

    @Test
    fun `completed checkout keeps Worker allocated total after Admin rate changes`() {
        val o1 = OrderRecord(
            orderId = "o1", status = "DELIVERED", riderEarning = 10.0, distanceKm = 2.0
        )
        val o2 = OrderRecord(
            orderId = "o2", status = "DELIVERED", riderEarning = 28.0, distanceKm = 3.0
        )
        val trip = TripGroup(
            tripId = "trip_locked", customerUid = "c1", phone = "", address = "",
            customerLat = null, customerLng = null, locationLink = "",
            paymentMode = "COD", paymentStatus = "COD", emergencyAlert = false,
            emergencyDetails = "", assignedAt = 1L, orders = listOf(o1, o2)
        )
        val summary = RiderEarningsCalculator.calculateTripEarning(
            trip, emptyMap(), AdminSettings(riderMinTripEarning = 50.0, riderPerKmRate = 99.0),
            deliveredOnly = true
        )
        assertEquals(38.0, summary.totalEarning, 0.001)
        assertEquals(5.0, summary.totalDistanceKm!!, 0.001)
        assertTrue(summary.isLocked)
    }

    @Test
    fun `verified COD settlements reduce cash in hand and pending ones stay pending`() {
        val settlements = listOf(
            SettlementRecord(id = "s1", amount = 125.0, status = "VERIFIED"),
            SettlementRecord(id = "s2", amount = 75.0, status = "APPROVED"), // legacy status
            SettlementRecord(id = "s3", amount = 30.0, status = "PENDING"),
            SettlementRecord(id = "s4", amount = 400.0, status = "REJECTED"),
            SettlementRecord(id = "s5", amount = -5.0, status = "VERIFIED"),
            SettlementRecord(id = "s6", amount = Double.NaN, status = "VERIFIED")
        )

        assertEquals(200.0, RiderEarningsCalculator.calculateVerifiedCodDeposits(settlements), 0.001)
        assertEquals(30.0, RiderEarningsCalculator.calculatePendingCodSettlements(settlements), 0.001)
    }


    @Test
    fun `authoritative COD balance prevents already verified cash from appearing in hand`() {
        val cashInHand = RiderEarningsCalculator.resolveCodCashInHand(
            codCollected = 3796.0,
            codDeposited = 3796.0,
            codPending = 0.0,
            authoritativeAvailableForDeposit = 0.0
        )

        assertEquals(0.0, cashInHand, 0.001)
    }

    @Test
    fun `pending COD handover stays visible but is not depositable twice`() {
        val cashInHand = RiderEarningsCalculator.resolveCodCashInHand(
            codCollected = 3796.0,
            codDeposited = 2847.0,
            codPending = 949.0,
            authoritativeAvailableForDeposit = 0.0
        )

        assertEquals(949.0, cashInHand, 0.001)
        assertEquals(0.0, cashInHand - 949.0, 0.001)
    }

    @Test
    fun `legacy Worker falls back to collected minus verified deposits`() {
        val cashInHand = RiderEarningsCalculator.resolveCodCashInHand(
            codCollected = 3796.0,
            codDeposited = 949.0,
            codPending = 0.0,
            authoritativeAvailableForDeposit = null
        )

        assertEquals(2847.0, cashInHand, 0.001)
    }

    @Test
    fun `production earning policy is fixed 12 through 2km then 4 per started extra km`() {
        val settings = AdminSettings()
        val expected = listOf(
            1.0 to 12.0,
            1.9 to 12.0,
            2.0 to 12.0,
            2.001 to 16.0,
            3.0 to 16.0,
            3.001 to 20.0,
            4.0 to 20.0,
            4.001 to 24.0
        )
        expected.forEachIndexed { index, (distance, earning) ->
            val result = RiderEarningsCalculator.calculateOrderEarning(
                OrderRecord(orderId = "policy-$index", distanceKm = distance),
                null,
                settings
            )
            assertEquals("distance=$distance", earning, result.totalEarning, 0.001)
        }
    }

    @Test
    fun `rider estimate follows Worker started-kilometre minimum-pay formula`() {
        val settings = AdminSettings(
            riderBaseFee = 12.0,
            riderMinTripEarning = 12.0,
            riderBaseDistanceKm = 2.0,
            riderPerKmRate = 4.0
        )
        val included = RiderEarningsCalculator.calculateOrderEarning(
            OrderRecord(orderId = "included", distanceKm = 2.0), null, settings
        )
        val justOver = RiderEarningsCalculator.calculateOrderEarning(
            OrderRecord(orderId = "over", distanceKm = 2.001), null, settings
        )
        val fourKm = RiderEarningsCalculator.calculateOrderEarning(
            OrderRecord(orderId = "four", distanceKm = 4.0), null, settings
        )

        assertEquals(12.0, included.totalEarning, 0.001)
        assertEquals(16.0, justOver.totalEarning, 0.001)
        assertEquals(20.0, fourKm.totalEarning, 0.001)
    }

}
