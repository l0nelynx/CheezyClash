package com.cheezy.freedom.clash

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class NetworkChangeTrackerTest {
    private val wifi = 1L
    private val mobile = 2L
    private val link = NetworkChangeTracker.Link(listOf("192.0.2.1"), setOf("192.0.2.2/24"))

    @Test fun handoverResetsEvenWithIdenticalDnsAndNoLostCallback() {
        val tracker = NetworkChangeTracker(bestOnly = true, pinned = null)
        assertTrue(tracker.linkChanged(wifi, link))
        assertFalse(tracker.linkChanged(wifi, link))
        assertTrue(tracker.linkChanged(mobile, link))
        assertFalse(tracker.lost(wifi))
        assertTrue(tracker.linkChanged(wifi, link))
    }

    @Test fun dnsAddressLossAndReconnectionInvalidateOldLookups() {
        val tracker = NetworkChangeTracker(bestOnly = true, pinned = null)
        val newDns = link.copy(dns = listOf("2001:db8::1"))
        val newIp = newDns.copy(addresses = setOf("2001:db8::2/64"))
        assertTrue(tracker.linkChanged(wifi, link))
        assertTrue(tracker.linkChanged(wifi, newDns))
        assertTrue(tracker.linkChanged(wifi, newIp))
        assertFalse(tracker.linkChanged(wifi, newIp))
        assertTrue(tracker.lost(wifi))
        assertFalse(tracker.lost(wifi))
        assertTrue(tracker.linkChanged(wifi, newIp))
    }

    @Test fun olderAndroidTracksBothLinksAndChangesInValidation() {
        val tracker = NetworkChangeTracker(bestOnly = false, pinned = null)
        assertFalse(tracker.validationChanged(wifi, true))
        assertTrue(tracker.linkChanged(wifi, link))
        assertTrue(tracker.linkChanged(mobile, link))
        assertFalse(tracker.linkChanged(wifi, link))
        assertTrue(tracker.validationChanged(wifi, false))
        assertFalse(tracker.validationChanged(wifi, false))
        assertTrue(tracker.validationChanged(wifi, true))
        assertTrue(tracker.lost(wifi))
        assertFalse(tracker.validationChanged(wifi, false))
        assertFalse(tracker.linkChanged(mobile, link))
    }

    @Test fun wapIgnoresUnrelatedChangesAndDoesNotFallBackAfterLoss() {
        val tracker = NetworkChangeTracker(bestOnly = false, pinned = mobile)
        assertTrue(tracker.linkChanged(mobile, link))
        assertFalse(tracker.linkChanged(wifi, link))
        assertFalse(tracker.validationChanged(wifi, true))
        assertFalse(tracker.validationChanged(wifi, false))
        assertFalse(tracker.lost(wifi))
        assertTrue(tracker.linkChanged(mobile, link.copy(dns = emptyList())))
        assertTrue(tracker.lost(mobile))
        assertFalse(tracker.linkChanged(wifi, link))
    }
}
