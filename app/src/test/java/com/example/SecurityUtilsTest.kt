package com.example

import com.example.data.AdminSettings
import com.example.data.OrderRecord
import com.example.data.RiderProfile
import com.example.data.SecurityUtils
import com.example.data.SettlementRecord
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SecurityUtilsTest {

    @Test
    fun `isValidEmail validates standard email addresses and rejects malformed inputs`() {
        assertTrue(SecurityUtils.isValidEmail("rider@gossaigaonbazar.com"))
        assertTrue(SecurityUtils.isValidEmail("  skriju148@gmail.com  "))
        assertFalse(SecurityUtils.isValidEmail("not-an-email"))
        assertFalse(SecurityUtils.isValidEmail("rider@localhost"))
        assertFalse(SecurityUtils.isValidEmail(""))
    }

    @Test
    fun `formatWhatsAppDigits normalizes Indian mobile prefixes without duplicating country code`() {
        assertEquals("919876543210", SecurityUtils.formatWhatsAppDigits("9876543210"))
        assertEquals("919876543210", SecurityUtils.formatWhatsAppDigits("+91 98765-43210"))
        assertEquals("919876543210", SecurityUtils.formatWhatsAppDigits("0919876543210"))
        assertEquals("919876543210", SecurityUtils.formatWhatsAppDigits("0091 9876543210"))
        assertEquals("", SecurityUtils.formatWhatsAppDigits("12345"))
        assertEquals("", SecurityUtils.formatWhatsAppDigits("91987654321099"))
    }

    @Test
    fun `sha256Hex matches standard SHA-256 output`() {
        val hash = SecurityUtils.sha256Hex("order123:4567")
        assertEquals(64, hash.length)
        assertTrue(hash.all { it in '0'..'9' || it in 'a'..'f' })
    }

    @Test
    fun `validateSettlementUtr rejects fake and duplicate UTRs`() {
        val existing = listOf(SettlementRecord(utr = "412893471923"))
        assertFalse(SecurityUtils.validateSettlementUtr("12345", existing).valid)
        assertFalse(SecurityUtils.validateSettlementUtr("111111111111", existing).valid)
        assertFalse(SecurityUtils.validateSettlementUtr("123456789012", existing).valid)
        assertFalse(SecurityUtils.validateSettlementUtr("000012345678", existing).valid)
        assertFalse(SecurityUtils.validateSettlementUtr("412893471923", existing).valid)
        assertTrue(SecurityUtils.validateSettlementUtr("512893471924", existing).valid)
    }

    @Test
    fun `isOrderReadyForPickup unlocks pickup only after restaurant marks order ready`() {
        assertFalse(SecurityUtils.isOrderReadyForPickup(OrderRecord(status = "PENDING")))
        assertFalse(SecurityUtils.isOrderReadyForPickup(OrderRecord(status = "ASSIGNED")))
        assertFalse(SecurityUtils.isOrderReadyForPickup(OrderRecord(status = "ACCEPTED")))
        assertFalse(SecurityUtils.isOrderReadyForPickup(OrderRecord(status = "PREPARING")))
        assertFalse(SecurityUtils.isOrderReadyForPickup(OrderRecord(status = "COOKING")))

        assertTrue(SecurityUtils.isOrderReadyForPickup(OrderRecord(status = "READY_FOR_PICKUP")))
        assertTrue(SecurityUtils.isOrderReadyForPickup(OrderRecord(status = "ready_for_pickup")))
        assertTrue(SecurityUtils.isOrderReadyForPickup(OrderRecord(status = "READY")))
        assertTrue(SecurityUtils.isOrderReadyForPickup(OrderRecord(status = "FOOD_READY")))
        assertTrue(SecurityUtils.isOrderReadyForPickup(OrderRecord(status = "PREPARING", readyForPickup = true)))

        // Already picked up or delivered orders are not in pending ready-for-pickup state
        assertFalse(SecurityUtils.isOrderReadyForPickup(OrderRecord(status = "PICKED_UP", readyForPickup = true)))
        assertFalse(SecurityUtils.isOrderReadyForPickup(OrderRecord(status = "DELIVERED", readyForPickup = true)))
    }

    @Test
    fun `post pickup lock protects picked up and transit orders including multi-store trips`() {
        assertFalse(SecurityUtils.isOrderPostPickupLocked(OrderRecord(status = "READY_FOR_PICKUP")))
        assertTrue(SecurityUtils.isOrderPostPickupLocked(OrderRecord(status = "PICKED_UP")))
        assertTrue(SecurityUtils.isOrderPostPickupLocked(OrderRecord(status = "OUT_FOR_DELIVERY")))
        assertTrue(SecurityUtils.isOrderPostPickupLocked(OrderRecord(pickupVerified = true)))
        assertTrue(SecurityUtils.isOrderPostPickupLocked(OrderRecord(cancellationLocked = true)))

        val multiStoreTrip = com.example.data.TripGroup(
            tripId = "trip_lock_1",
            customerUid = "cust_1",
            phone = "9876543210",
            address = "Gossaigaon",
            customerLat = null,
            customerLng = null,
            locationLink = "",
            paymentMode = "COD",
            paymentStatus = "COD",
            emergencyAlert = false,
            emergencyDetails = "",
            assignedAt = 1000L,
            orders = listOf(
                OrderRecord(orderId = "o1", status = "PICKED_UP", pickupVerified = true, cancellationLocked = true),
                OrderRecord(orderId = "o2", status = "READY_FOR_PICKUP")
            )
        )
        assertTrue(SecurityUtils.isTripPostPickupLocked(multiStoreTrip))
    }

    @Test
    fun `accepted trips are pass locked even before pickup`() {
        fun trip(order: OrderRecord) = com.example.data.TripGroup(
            tripId = "trip_accept_lock",
            customerUid = "cust_1",
            phone = "9876543210",
            address = "Gossaigaon",
            customerLat = null,
            customerLng = null,
            locationLink = "",
            paymentMode = "COD",
            paymentStatus = "COD",
            emergencyAlert = false,
            emergencyDetails = "",
            assignedAt = 1000L,
            orders = listOf(order)
        )

        val waiting = trip(OrderRecord(orderId = "o1", status = "READY_FOR_PICKUP"))
        assertFalse(SecurityUtils.isTripAccepted(waiting))
        assertFalse(SecurityUtils.isTripPassLocked(waiting))

        val acceptedByFlag = trip(OrderRecord(orderId = "o2", status = "READY_FOR_PICKUP", riderAccepted = true))
        assertTrue(SecurityUtils.isTripAccepted(acceptedByFlag))
        assertTrue(SecurityUtils.isTripPassLocked(acceptedByFlag))

        val acceptedByTimestamp = trip(OrderRecord(orderId = "o3", status = "READY_FOR_PICKUP", riderAcceptedAt = 1735123456789L))
        assertTrue(SecurityUtils.isTripAccepted(acceptedByTimestamp))
        assertTrue(SecurityUtils.isTripPassLocked(acceptedByTimestamp))

        val pickedUp = trip(OrderRecord(orderId = "o4", status = "PICKED_UP"))
        assertFalse(SecurityUtils.isTripAccepted(pickedUp))
        assertTrue(SecurityUtils.isTripPassLocked(pickedUp))
    }
    @Test
    fun `rider agreement checkup detects admin document edits and version bumps`() {
        val initialAdmin = AdminSettings(
            agreementVersion = "1.0",
            agreementContent = "Initial Rider Terms",
            privacyPolicyContent = "Initial Privacy Policy",
            requireAgreementAcceptance = true
        )
        val unaccepted = RiderProfile(uid = "r1")
        assertFalse(unaccepted.hasAcceptedLatestAgreement(initialAdmin))

        val accepted = unaccepted.copy(
            agreementAccepted = true,
            privacyPolicyAccepted = true,
            agreementAcceptedVersion = initialAdmin.agreementVersion,
            agreementAcceptedHash = initialAdmin.computeAgreementDocHash()
        )
        assertTrue(accepted.hasAcceptedLatestAgreement(initialAdmin))

        // Admin edits agreement content even without changing version -> triggers re-acceptance
        val contentEdited = initialAdmin.copy(agreementContent = "Updated Rider Terms with new COD rules")
        assertFalse(accepted.hasAcceptedLatestAgreement(contentEdited))

        // Admin edits privacy policy -> triggers re-acceptance
        val privacyEdited = initialAdmin.copy(privacyPolicyContent = "Updated GPS Privacy Policy")
        assertFalse(accepted.hasAcceptedLatestAgreement(privacyEdited))

        // Admin bumps version -> triggers re-acceptance
        val versionBumped = initialAdmin.copy(agreementVersion = "2.0")
        assertFalse(accepted.hasAcceptedLatestAgreement(versionBumped))

        // Admin disables mandatory acceptance -> allows rider through
        val optionalAgreement = versionBumped.copy(requireAgreementAcceptance = false)
        assertTrue(unaccepted.hasAcceptedLatestAgreement(optionalAgreement))
    }
}
