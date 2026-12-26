package com.example

import com.example.data.OrderRecord
import com.example.data.PickupCodeAccessPolicy
import com.example.data.RiderEarningsCalculator
import com.example.data.SettlementRecord
import com.example.data.normalizeRiderKycStatus
import com.example.data.resolveAlertingTripIds
import com.example.data.resolveAssignmentStartedAtMs
import org.junit.Assert.*
import org.junit.Test

/**
 * Example local unit test, which will execute on the development machine (host).
 *
 * See [testing documentation](http://d.android.com/tools/testing).
 */
class ExampleUnitTest {
  @Test
  fun addition_isCorrect() {
    assertEquals(4, 2 + 2)
  }

  @Test
  fun acceptanceCountdownStartsAtAssignmentNotOrderCreation() {
    val createdAtMs = 1_000_000L
    val assignedAtMs = createdAtMs + 39_000L
    val nowMs = assignedAtMs

    val countdownAnchor = resolveAssignmentStartedAtMs(
      explicitAssignedAtMs = null,
      dispatchUpdatedAtMs = assignedAtMs,
      createdAtMs = createdAtMs
    )

    assertEquals(assignedAtMs, countdownAnchor)
    val remainingSeconds = 45 - ((nowMs - countdownAnchor!!) / 1_000L).toInt()
    assertEquals(45, remainingSeconds)

    // This reproduces the previous bug: a 45-second window appeared as 6 seconds
    // when the Rider app incorrectly used the order's older createdAt timestamp.
    val oldRemainingSeconds = 45 - ((nowMs - createdAtMs) / 1_000L).toInt()
    assertEquals(6, oldRemainingSeconds)
  }

  @Test
  fun explicitAssignmentTimestampWinsAndLegacyOrdersFallbackSafely() {
    val explicitAssignedAtMs = 2_000_000L
    val dispatchUpdatedAtMs = 2_004_000L
    val createdAtMs = 1_900_000L

    assertEquals(
      explicitAssignedAtMs,
      resolveAssignmentStartedAtMs(explicitAssignedAtMs, dispatchUpdatedAtMs, createdAtMs)
    )
    assertEquals(
      createdAtMs,
      resolveAssignmentStartedAtMs(null, null, createdAtMs)
    )
    assertNull(resolveAssignmentStartedAtMs(null, null, null))
  }

  @Test
  fun assignedTripRingtoneContinuesOnlyWhileNewTripIsPending() {
    val firstAlert = resolveAlertingTripIds(
      previouslyAlertingTripIds = emptySet(),
      currentlyPendingTripIds = setOf("trip-new"),
      newlyAssignedTripIds = setOf("trip-new")
    )
    assertEquals(setOf("trip-new"), firstAlert)

    val withSecondTrip = resolveAlertingTripIds(
      previouslyAlertingTripIds = firstAlert,
      currentlyPendingTripIds = setOf("trip-new", "trip-second"),
      newlyAssignedTripIds = setOf("trip-second")
    )
    assertEquals(setOf("trip-new", "trip-second"), withSecondTrip)

    // Accepting the first trip stops only that trip's alert; another pending
    // newly assigned trip keeps its ringtone active.
    val afterFirstAccepted = resolveAlertingTripIds(
      previouslyAlertingTripIds = withSecondTrip,
      currentlyPendingTripIds = setOf("trip-second"),
      newlyAssignedTripIds = emptySet()
    )
    assertEquals(setOf("trip-second"), afterFirstAccepted)

    // Passing/removing the final trip stops the looping ringtone.
    val afterPassed = resolveAlertingTripIds(
      previouslyAlertingTripIds = afterFirstAccepted,
      currentlyPendingTripIds = emptySet(),
      newlyAssignedTripIds = emptySet()
    )
    assertTrue(afterPassed.isEmpty())

    // Initial sync does not start a ringtone for an old pending trip.
    assertTrue(
      resolveAlertingTripIds(
        previouslyAlertingTripIds = emptySet(),
        currentlyPendingTripIds = setOf("old-trip"),
        newlyAssignedTripIds = emptySet()
      ).isEmpty()
    )
  }

  @Test
  fun riderKycApprovedBackendStatusIsDisplayedAsVerified() {
    assertEquals("VERIFIED", normalizeRiderKycStatus("approved"))
    assertEquals("VERIFIED", normalizeRiderKycStatus("APPROVED"))
    assertEquals("VERIFIED", normalizeRiderKycStatus("verified"))
    assertEquals("PENDING", normalizeRiderKycStatus("pending"))
    assertEquals("PENDING", normalizeRiderKycStatus("under_review"))
    assertEquals("REJECTED", normalizeRiderKycStatus("rejected"))
    assertEquals("NOT_SUBMITTED", normalizeRiderKycStatus(""))
    assertEquals("NOT_SUBMITTED", normalizeRiderKycStatus("not_submitted"))
  }

  @Test
  fun verifiedCodSettlementOverridesAStaleLowerFinancialSummary() {
    val verified = listOf(
      SettlementRecord(id = "ADM-744999", amount = 2847.00, status = "VERIFIED")
    )

    assertEquals(
      2847.00,
      RiderEarningsCalculator.resolveVerifiedCodDepositedTotal(0.0, verified),
      0.001
    )
    assertEquals(
      2847.00,
      RiderEarningsCalculator.resolveVerifiedCodDepositedTotal(null, verified),
      0.001
    )
    // A correct larger D1 lifetime total must never be reduced by the limited feed.
    assertEquals(
      5000.00,
      RiderEarningsCalculator.resolveVerifiedCodDepositedTotal(5000.00, verified),
      0.001
    )
    // Pending handovers are not treated as settled cash.
    assertEquals(
      0.0,
      RiderEarningsCalculator.resolveVerifiedCodDepositedTotal(
        0.0,
        listOf(SettlementRecord(id = "pending", amount = 2847.00, status = "PENDING"))
      ),
      0.001
    )
  }

  @Test
  fun pickupCodeAppearsOnlyForAcceptedReadyOrderAtCurrentStore() {
    val acceptedReady = OrderRecord(
      orderId = "order-123456",
      riderAccepted = true,
      readyForPickup = true,
      status = "READY_FOR_PICKUP",
      pickupOtp = "5824"
    )
    assertEquals("5824", PickupCodeAccessPolicy.visibleCode(acceptedReady, true, 0.10))
    assertNull(PickupCodeAccessPolicy.visibleCode(acceptedReady, false, 0.10))
    assertNull(PickupCodeAccessPolicy.visibleCode(acceptedReady.copy(riderAccepted = false), true, 0.10))
    assertNull(PickupCodeAccessPolicy.visibleCode(acceptedReady.copy(readyForPickup = false, status = "PREPARING"), true, 0.10))
    assertNull(PickupCodeAccessPolicy.visibleCode(acceptedReady, true, 0.151))
    assertNull(PickupCodeAccessPolicy.visibleCode(acceptedReady, true, null))
    assertNull(PickupCodeAccessPolicy.visibleCode(acceptedReady.copy(pickupOtp = "12A4"), true, 0.10))
    assertNull(PickupCodeAccessPolicy.visibleCode(acceptedReady.copy(pickupOtp = "12345"), true, 0.10))
  }


}
