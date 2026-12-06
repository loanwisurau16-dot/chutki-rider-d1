package com.example

import com.example.data.OrderRecord
import com.example.data.PickupCodeAccessPolicy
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
