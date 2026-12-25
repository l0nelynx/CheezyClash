package com.cheezy.freedom.clash

import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.FlowPreview
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow
import kotlinx.coroutines.flow.debounce

/** Network callbacks run serially. Only changes that can affect DNS matter here. */
internal class NetworkChangeTracker(
    private val bestOnly: Boolean,
    private val pinned: Long?,
) {
    data class Link(val dns: List<String>, val addresses: Set<String>)

    private val links = mutableMapOf<Long, Link>()
    private val validated = mutableMapOf<Long, Boolean>()

    fun validationChanged(id: Long, valid: Boolean): Boolean {
        // On older Android versions a route can change while both links stay available.
        if (bestOnly || pinned != null) return false
        val previous = validated.put(id, valid)
        return previous != null && previous != valid
    }

    fun linkChanged(id: Long, link: Link): Boolean {
        if (pinned != null && id != pinned) return false
        // A best-network handover can arrive without onLost for the old network.
        if (bestOnly && id !in links) links.clear()
        return links.put(id, link) != link
    }

    fun lost(id: Long): Boolean {
        validated.remove(id)
        return links.remove(id) != null
    }
}

/** Observe physical links passively. The app's default network may be its own VPN. */
@OptIn(FlowPreview::class)
internal fun networkChanges(cm: ConnectivityManager, pinned: Network?): Flow<Unit> = callbackFlow {
    val request = NetworkRequest.Builder()
        .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        .addCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN)
        .build()
    val bestOnly = Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && pinned == null
    val tracker = NetworkChangeTracker(bestOnly, pinned?.networkHandle)
    val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) {
            val valid = caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            if (tracker.validationChanged(network.networkHandle, valid)) trySend(Unit)
        }

        override fun onLinkPropertiesChanged(network: Network, properties: LinkProperties) {
            val link = NetworkChangeTracker.Link(
                properties.dnsServers.mapNotNull { it.hostAddress },
                properties.linkAddresses.map { it.toString() }.toSet(),
            )
            if (tracker.linkChanged(network.networkHandle, link)) trySend(Unit)
        }

        override fun onLost(network: Network) {
            if (tracker.lost(network.networkHandle)) trySend(Unit)
        }
    }
    val handler = Handler(Looper.getMainLooper())
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S && bestOnly) {
        cm.registerBestMatchingNetworkCallback(request, callback, handler)
    } else {
        cm.registerNetworkCallback(request, callback, handler)
    }
    awaitClose { cm.unregisterNetworkCallback(callback) }
}.debounce(150) // Coalesce loss, availability and link updates during a handover.
