package com.cheezy.freedom.clash

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.VpnService
import android.net.Network
import android.os.Build
import android.os.IInterface
import android.service.quicksettings.TileService
import android.os.SystemClock
import android.util.Log
import android.os.RemoteCallbackList
import android.os.RemoteException
import com.cheezy.freedom.MainActivity
import com.cheezy.freedom.R
import com.cheezy.freedom.VpnTileService
import com.github.kr328.clash.core.Clash
import com.github.kr328.clash.core.model.PowerSaveMode
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.catch
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.runBlocking
import java.io.File
import java.net.URL
import org.json.JSONObject

class ClashVpnService : VpnService() {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    /** Dedicated pool for binder stubs — avoids starving the default IO pool / binder threads indefinitely. */
    private val binderDispatcher = Dispatchers.IO.limitedParallelism(1)
    /** Health checks may take several seconds and must not block state/config Binder queries. */
    private val healthDispatcher = Dispatchers.IO.limitedParallelism(1)
    private val lifecycleMutex = Mutex()
    private var startJob: Job? = null
    private var stopJob: Job? = null
    private var trafficJob: Job? = null
    private var networkJob: Job? = null
    // A profile reload can acquire a different cellular network while TUN stays up.
    private val pinnedNetwork = MutableStateFlow<Network?>(null)
    private var logJob: Job? = null
    private var powerSaveMonitor: PowerSaveMonitor? = null
    @Volatile private var lastStartId: Int = 0
    @Volatile private var pendingStopStartId: Int = 0

    // AC settings captured from the start Intent (written by the main process).
    // SharedPreferences cannot be relied on across processes — the :vpn process
    // has its own stale cache. The main process passes fresh values via extras.
    private var acEnabled = false
    private var acForceIncluded: Set<String> = emptySet()
    private var acForceExcluded: Set<String> = emptySet()
    private var localProxyEnabled = false
    private var wapSettings = WapSettings()
    private var wapSession: WapNetworkSession? = null
    private var subscriptionHost: String? = null
    private var runtimeConfigPrepared = false

    /** Proxy selections snapshot from main (group -> proxy), same cross-process rationale as AC. */
    private var startupSelections: Map<String, String> = emptyMap()

    // Directory of the active profile's config (profiles/<id>/). The core HOME
    // stays filesDir/clash (shared static), but the *load* directory is per
    // profile. The main process passes the active dir via Intent extras (start)
    // or loadConfig(path); we only fall back to reading it from disk on a fresh
    // (OS-restarted) process, where SharedPreferences are authoritative.
    @Volatile
    private var activeConfigDir: File = File("")

    // Signature (mtime:size) of the config.yaml currently loaded into the core.
    // Lets us skip a redundant native reload on the hot start path when the
    // Proxies tab (or a warm-up) has already loaded the same config.
    @Volatile
    private var loadedConfigSig: String? = null

    private fun configSignature(): String {
        val f = activeConfigDir.resolve("config.yaml")
        return "${f.lastModified()}:${f.length()}"
    }

    /**
     * Loads config.yaml from [activeConfigDir] into the core only if it isn't
     * already loaded with the same content. Shared by the binder's loadConfig
     * (warm-up / Proxies tab) and startClash, so the config is parsed once, not
     * on every entry point.
     */
    private suspend fun ensureConfigLoaded() {
        prepareRuntimeConfig()
        val sig = configSignature()
        val alreadyLoaded = loadedConfigSig == sig &&
            runCatching { Clash.queryGroupNames(false).isNotEmpty() }.getOrDefault(false)
        if (alreadyLoaded) return
        Clash.load(activeConfigDir)
        loadedConfigSig = sig
    }

    private suspend fun prepareRuntimeConfig() {
        if (runtimeConfigPrepared) return
        wapSession?.close()
        wapSession = null
        if (wapSettings.enabled) {
            val session = WapNetworkManager.acquire(
                context = this,
                settings = wapSettings,
                onLost = ::onWapNetworkLost,
                onProxyChanged = ::onWapProxyChanged,
            )
            wapSession = session
            ConfigOverrideManager.rebuildForVpn(
                context = this,
                dir = activeConfigDir,
                proxy = session.proxy,
                subscriptionHost = subscriptionHost,
                localProxyEnabled = localProxyEnabled,
            )
            Clash.installSocketPolicy(
                tcpOnly = true,
                markSocket = ::markOutboundSocket,
                querySocketUid = { _, _, _ -> 0 },
            )
        } else {
            ConfigOverrideManager.rebuildForVpn(
                context = this,
                dir = activeConfigDir,
                proxy = null,
                subscriptionHost = subscriptionHost,
                localProxyEnabled = localProxyEnabled,
            )
        }
        pinnedNetwork.value = wapSession?.network
        loadedConfigSig = null
        runtimeConfigPrepared = true
    }

    private fun markOutboundSocket(fd: Int): Boolean {
        val session = wapSession
        return if (wapSettings.enabled) {
            session?.bindAndProtect(fd, ::protect) == true
        } else {
            protect(fd)
        }
    }

    private fun onWapNetworkLost(network: Network) {
        if (wapSession?.network != network) return
        failClosedWap("Cellular WAP network lost")
    }

    private fun onWapProxyChanged(proxy: ResolvedWapProxy) {
        if (wapSession?.proxy == proxy) return
        failClosedWap("APN proxy changed; restart VPN")
    }

    private fun failClosedWap(message: String) {
        scope.launch {
            ClashState.setError(message)
            ClashState.setPhase(ConnectionPhase.ERROR)
            requestStop(preserveError = true)
        }
    }

    private val trafficWakeup = kotlinx.coroutines.channels.Channel<Unit>(kotlinx.coroutines.channels.Channel.CONFLATED)
    private val callbacks = newCallbackList<IClashCallback>()
    private val logCallbacks = newCallbackList<ILogcatCallback>()

    private val binder = object : IClashInterface.Stub() {
        override fun refreshCrashReportingPolicy() = com.cheezy.freedom.diagnostics.CrashReporting.refreshVpnPolicy()
        override fun registerCallback(callback: IClashCallback) {
            callbacks.register(callback)
            trafficWakeup.trySend(Unit)
            // Immediately send current state to the new subscriber
            try {
                callback.onStateChanged(ClashState.running.value, ClashState.lastError.value)
                callback.onPhaseChanged(ClashState.phase.value.ordinal)
                callback.onActiveProxyChanged(ClashState.activeProxy.value)
                callback.onIpAddressesUpdated(ClashState.tunAddress.value, ClashState.localIp.value)
            } catch (e: RemoteException) {
                Log.w(TAG, "Dead callback during register", e)
            }
        }

        override fun unregisterCallback(callback: IClashCallback) {
            callbacks.unregister(callback)
            trafficWakeup.trySend(Unit)
        }

        override fun isRunning(): Boolean = ClashState.running.value

        override fun stopVpn(callback: IClashStopCallback) {
            // Keep lifecycle requests on main, just like onStartCommand. The caller
            // retains its binding until teardown (including stopSelf) is complete.
            scope.launch(Dispatchers.Main.immediate) {
                requestStop().join()
                runCatching { callback.onStopped(ClashState.phase.value.ordinal, ClashState.lastError.value) }
                    .onFailure { Log.w(TAG, "Stop acknowledgement failed", it) }
            }
        }

        override fun loadConfig(path: String) = runBlocking(binderDispatcher) {
            withTimeout(30_000) {
                val canonical = path.takeIf { it.isNotBlank() }?.let { File(it).canonicalFile }
                val profilesRoot = ProfileStore.profilesRoot(this@ClashVpnService).canonicalFile
                if (canonical != null) {
                    require(
                        canonical.path == profilesRoot.path ||
                            canonical.path.startsWith(profilesRoot.path + File.separator)
                    ) { "loadConfig path outside profiles root: $path" }
                    activeConfigDir = canonical
                    runtimeConfigPrepared = false
                }
                ensureConfigLoaded()
            }
        }

        override fun queryGroupNames(excludeNotSelectable: Boolean): String = runBlocking(binderDispatcher) {
            withTimeout(15_000) {
                com.github.kr328.clash.core.bridge.Bridge.nativeQueryGroupNames(excludeNotSelectable)
            }
        }

        override fun queryGroup(name: String, sort: String): String? = runBlocking(binderDispatcher) {
            withTimeout(15_000) {
                com.github.kr328.clash.core.bridge.Bridge.nativeQueryGroup(name, sort)
            }
        }

        override fun patchSelector(group: String, name: String): Boolean = runBlocking(binderDispatcher) {
            withTimeout(30_000) {
                val ok = Clash.patchSelector(group, name)
                if (ok) {
                    // Selections are persisted only in the main process (see ClashRemoteManager).
                    // Writing SharedPreferences from :vpn races with the main-process cache.
                    scope.launch {
                        val first = Clash.queryGroupNames(true).firstOrNull()
                        if (group == first) {
                            ClashState.setActiveProxy(name)
                        }
                    }
                }
                ok
            }
        }

        override fun healthCheckAll(): Boolean = runBlocking(healthDispatcher) {
            runCatching { withTimeout(8_000) { Clash.healthCheckAll() } }
                .onFailure { Log.w(TAG, "Health check all failed", it) }
                .isSuccess
        }

        override fun healthCheckGroup(name: String): Boolean = runBlocking(healthDispatcher) {
            runCatching { withTimeout(7_000) { Clash.healthCheckGroup(name) } }
                .onFailure { Log.w(TAG, "Health check group failed: $name", it) }
                .isSuccess
        }

        override fun healthCheckProxy(group: String, proxy: String): Boolean = runBlocking(healthDispatcher) {
            runCatching { withTimeout(7_000) { Clash.healthCheckProxy(group, proxy) } }
                .onFailure { Log.w(TAG, "Health check proxy failed: $group -> $proxy", it) }
                .isSuccess
        }

        override fun subscribeLogcat(callback: ILogcatCallback) {
            logCallbacks.register(callback)
            ensureLogSubscription()
        }

        override fun unsubscribeLogcat(callback: ILogcatCallback) {
            logCallbacks.unregister(callback)
        }
    }

    private fun ensureLogSubscription() {
        if (logJob?.isActive == true) return
        logJob = scope.launch {
            com.github.kr328.clash.core.bridge.Bridge.nativeSubscribeLogcat(object : com.github.kr328.clash.core.bridge.LogcatInterface {
                override fun received(jsonPayload: String) {
                    broadcastRemote(logCallbacks) { it.onLogReceived(jsonPayload) }
                }
            })
        }
    }

    override fun onBind(intent: Intent?): android.os.IBinder? {
        if (intent?.action == "com.cheezy.freedom.clash.IClashInterface") {
            return binder
        }
        return super.onBind(intent)
    }

    override fun onCreate() {
        super.onCreate()
        com.cheezy.freedom.diagnostics.CrashReporting.stage("SERVICE_CREATE")
        ClashCore.init(this)
        powerSaveMonitor = PowerSaveMonitor(this) { mode ->
            Clash.setPowerSaveMode(mode)
            trafficWakeup.trySend(Unit)
            Log.i(TAG, "Core power-save mode: $mode")
        }.also { it.start() }
        // Default to the active profile dir from disk; overridden by the start
        // Intent extra / loadConfig(path) during normal operation.
        activeConfigDir = ProfileStore.activeDir(this)
        ensureChannel()
        
        // Forward ClashState changes (in this process) to all remote callbacks.
        // lastError must be collected on its own: early start failures never flip
        // running (stays false), so a running-only collector never pushes the ErrorCard.
        scope.launch {
            ClashState.running.collect { r ->
                broadcast { it.onStateChanged(r, ClashState.lastError.value) }
            }
        }
        scope.launch {
            ClashState.lastError.collect { err ->
                broadcast { it.onStateChanged(ClashState.running.value, err) }
            }
        }
        scope.launch {
            ClashState.phase.collect { p ->
                com.cheezy.freedom.diagnostics.CrashReporting.stage(p.name)
                broadcast { it.onPhaseChanged(p.ordinal) }
            }
        }
        scope.launch {
            ClashState.trafficNow.collect { t ->
                broadcast { it.onTrafficUpdated(t) }
            }
        }
        scope.launch {
            ClashState.activeProxy.collect { p ->
                broadcast { it.onActiveProxyChanged(p) }
            }
        }
        scope.launch {
            kotlinx.coroutines.flow.combine(
                ClashState.tunAddress,
                ClashState.localIp
            ) { tun, local -> tun to local }.collect { (tun, local) ->
                broadcast { it.onIpAddressesUpdated(tun, local) }
            }
        }
    }

    private fun broadcast(action: (IClashCallback) -> Unit) {
        broadcastRemote(callbacks, action)
    }

    private fun <T : IInterface> newCallbackList(): RemoteCallbackList<T> =
        if (Build.VERSION.SDK_INT >= 36) {
            RemoteCallbackList.Builder<T>(RemoteCallbackList.FROZEN_CALLEE_POLICY_DROP).build()
        } else {
            RemoteCallbackList()
        }

    private fun <T : IInterface> broadcastRemote(
        list: RemoteCallbackList<T>,
        action: (T) -> Unit,
    ) = synchronized(list) {
        if (Build.VERSION.SDK_INT >= 36) {
            list.broadcast { callback ->
                try {
                    action(callback)
                } catch (e: RemoteException) {
                    Log.w(TAG, "Dead callback during broadcast", e)
                }
            }
        } else {
            val n = list.beginBroadcast()
            try {
                for (i in 0 until n) {
                    try {
                        action(list.getBroadcastItem(i))
                    } catch (e: RemoteException) {
                        Log.w(TAG, "Dead callback during broadcast", e)
                    }
                }
            } finally {
                list.finishBroadcast()
            }
        }
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        lastStartId = startId
        when (intent?.action) {
            ACTION_STOP -> {
                requestStop(startId)
                return START_NOT_STICKY
            }
        }
        if (intent == null && !isRequestedRunning()) {
            requestStop(startId)
            return START_NOT_STICKY
        }
        setRequestedRunning(true)
        // Read AC settings + active profile dir from Intent extras (provided by the
        // main process in start()). Falls back to SharedPreferences only when intent
        // is null (OS restart after OOM kill), in which case the :vpn process is fresh
        // and reads the correct values from disk.
        if (intent != null && intent.hasExtra(EXTRA_AC_ENABLED)) {
            acEnabled = intent.getBooleanExtra(EXTRA_AC_ENABLED, false)
            acForceIncluded = intent.getStringArrayExtra(EXTRA_AC_FORCE_INCLUDED)?.toSet() ?: emptySet()
            acForceExcluded = intent.getStringArrayExtra(EXTRA_AC_FORCE_EXCLUDED)?.toSet() ?: emptySet()
        } else {
            val ctx = this
            acEnabled = ConfigManager.isAccessControlEnabled(ctx)
            acForceIncluded = if (acEnabled) ConfigManager.getUserForceIncluded(ctx) else emptySet()
            acForceExcluded = if (acEnabled) ConfigManager.getUserForceExcluded(ctx) else emptySet()
        }
        localProxyEnabled = intent?.getBooleanExtra(EXTRA_LOCAL_PROXY_ENABLED, false)
            ?: ConfigOverrideManager.isEnabled(this, LocalProxyOverride.id)
        wapSettings = intent?.takeIf { it.hasExtra(EXTRA_WAP_MODE) }?.let {
            WapSettings(
                mode = runCatching { WapMode.valueOf(it.getStringExtra(EXTRA_WAP_MODE).orEmpty()) }
                    .getOrDefault(WapMode.OFF),
                host = it.getStringExtra(EXTRA_WAP_HOST).orEmpty().ifBlank { WapSettingsStore.DEFAULT_HOST },
                port = it.getIntExtra(EXTRA_WAP_PORT, WapSettingsStore.DEFAULT_PORT),
                username = it.getStringExtra(EXTRA_WAP_USERNAME).orEmpty(),
                password = it.getStringExtra(EXTRA_WAP_PASSWORD).orEmpty(),
            )
        } ?: WapSettingsStore.load(this)
        subscriptionHost = intent?.getStringExtra(EXTRA_SUBSCRIPTION_HOST)
            ?: ProfileStore.active(this)?.url?.let { runCatching { URL(it).host }.getOrNull() }
        runtimeConfigPrepared = false
        startupSelections = intent?.getStringExtra(EXTRA_SELECTIONS_JSON)?.let { parseSelectionsJson(it) }
            ?: ConfigManager.getSavedSelections(this)
        intent?.getStringExtra(EXTRA_ACTIVE_DIR)?.takeIf { it.isNotBlank() }?.let {
            activeConfigDir = File(it)
        }
        startForegroundCompat()
        startClash()
        return START_STICKY
    }

    private fun startClash() {
        if (startJob?.isActive == true) return
        if (ClashState.running.value && stopJob?.isActive != true) return
        val pendingStop = stopJob?.takeIf { it.isActive }
        startJob = scope.launch {
            pendingStop?.join()
            if (!isRequestedRunning()) return@launch
            lifecycleMutex.withLock {
                performStartClash()
            }
        }
    }

    private suspend fun performStartClash() {
            if (!isRequestedRunning()) return

            var fd = -1
            var fdOwned = true
            try {
                ClashState.setError(null)
                ClashState.setPhase(ConnectionPhase.LOADING)
                filesDir.resolve("clash").apply { mkdirs() } // core HOME (shared static)
                activeConfigDir.mkdirs()
                if (PendingConfig.promote(activeConfigDir)) runtimeConfigPrepared = false
                ensureConfigLoaded()

                // Apply user-saved proxies (snapshot from main via Intent extras).
                val currentGroups = Clash.queryGroupNames(false).toSet()
                startupSelections.forEach { (group, proxy) ->
                    if (group !in currentGroups) return@forEach
                    runCatching { Clash.patchSelector(group, proxy) }
                }

                val ctx = this@ClashVpnService
                val tunAddress = randomTunAddress()
                val tunGateway = tunAddress
                val tunPortal = neighborAddress(tunAddress)
                val dnsServer = VPN_DNS
                val stack = ConfigManager.readTunStack(activeConfigDir) ?: "gvisor"
                val base = ConfigManager.readExcludePackages(activeConfigDir).toMutableSet()
                val excludePackages = if (acEnabled) {
                    (base - acForceIncluded + acForceExcluded).toList()
                } else {
                    base.toList()
                }

                val builder = Builder()
                    .setSession(getString(R.string.app_name))
                    .setMtu(VPN_MTU)
                    .addAddress(tunAddress, 30)
                    .addAddress(VPN_ADDRESS_V6, 64)
                    .addRoute("0.0.0.0", 0)
//                    .addRoute("192.168.0.0", 16) // SpyWare detection risk
//                    .addRoute("10.0.0.0", 8)
//                    .addRoute("172.16.0.0", 12)
//                    .addRoute("172.0.0.0", 12)
                    .addRoute("::", 0)
                    .addDnsServer(dnsServer)
                    .setBlocking(false)
//                    .addDisallowedApplication(packageName) // Exclude ourselves (bad for strict DPI)

                excludePackages.forEach { pkg ->
                    runCatching { builder.addDisallowedApplication(pkg) }
                        .onFailure { Log.w(TAG, "exclude-package not installed, skipped: $pkg") }
                }

                ClashState.setPhase(ConnectionPhase.ESTABLISHING)
                val pfd = builder.establish() ?: error("VpnService.establish() returned null")
                fd = pfd.detachFd()

                // Publish state before starting the native tunnel.
                ClashState.setPhase(ConnectionPhase.STARTING)
                ClashState.setTunAddress(tunAddress)
                ClashState.setLocalIp(com.cheezy.freedom.util.NetworkUtils.getLocalIpAddress())
                ClashState.setRunning(true)
                ClashState.setPhase(ConnectionPhase.CONNECTED)
                updateTile()
                ClashState.setError(null)
                startTrafficPolling()

                Log.i(TAG, "Clash starting (stack=$stack, tun=$tunAddress, dns=$dnsServer, exclude=${excludePackages.size})")

                Clash.startTun(
                    fd = fd,
                    stack = stack,
                    gateway = "$tunGateway/30",
                    portal = tunPortal,
                    dns = dnsServer,
                    markSocket = ::markOutboundSocket,
                    querySocketUid = { _, _, _ -> 0 },
                )
                fdOwned = false
                networkJob = scope.launch {
                    val cm = getSystemService(ConnectivityManager::class.java) ?: return@launch
                    pinnedNetwork.collectLatest { pinned ->
                        networkChanges(cm, pinned)
                            .catch { Log.w(TAG, "Cannot monitor VPN network changes", it) }
                            .collect { Clash.resetDns() }
                    }
                }
            } catch (cancelled: CancellationException) {
                throw cancelled
            } catch (t: Throwable) {
                Log.e(TAG, "Failed to start Clash", t)
                if (fdOwned && fd >= 0) {
                    runCatching {
                        val jfd = java.io.FileDescriptor()
                        val setInt = java.io.FileDescriptor::class.java
                            .getDeclaredMethod("setInt$", Int::class.javaPrimitiveType)
                        setInt.isAccessible = true
                        setInt.invoke(jfd, fd)
                        android.system.Os.close(jfd)
                    }
                }
                // Push error to main UI before teardown (lastError collector → AIDL).
                ClashState.setError(t.message ?: t.javaClass.simpleName)
                ClashState.setPhase(ConnectionPhase.ERROR)
                setRequestedRunning(false)
                performStopClash(lastStartId, preserveError = true)
            }
    }

    @Synchronized
    private fun requestStop(stopStartId: Int = lastStartId, preserveError: Boolean = false): Job {
        setRequestedRunning(false)
        pendingStopStartId = maxOf(pendingStopStartId, stopStartId)
        trafficJob?.cancel()
        trafficJob = null
        startJob?.cancel()
        startJob = null

        stopJob?.takeIf { it.isActive }?.let { return it }

        if (!preserveError) ClashState.setPhase(ConnectionPhase.STOPPING)
        val stopping = scope.launch {
            lifecycleMutex.withLock {
                performStopClash(stopStartId, preserveError)
            }
        }
        stopJob = stopping
        return stopping
    }

    private suspend fun performStopClash(stopStartId: Int, preserveError: Boolean) {
        if (!preserveError) ClashState.setPhase(ConnectionPhase.STOPPING)
        networkJob?.cancelAndJoin()
        networkJob = null
        pinnedNetwork.value = null
        trafficJob?.cancel()
        trafficJob = null

        wapSession?.close()
        wapSession = null

        stopStage("tun-close") { Clash.stopTun() }
        stopStage("http-close") { Clash.stopHttp() }
        stopStage("socket-policy") { Clash.clearSocketPolicy() }
        stopStage("core-reset") { com.github.kr328.clash.core.bridge.Bridge.nativeReset() }

        runtimeConfigPrepared = false
        ClashState.setRunning(false)
        if (preserveError) {
            ClashState.setPhase(ConnectionPhase.ERROR)
        } else {
            ClashState.setPhase(ConnectionPhase.IDLE)
        }
        ClashState.setTunAddress(null)
        ClashState.setLocalIp(null)
        ClashState.setActiveProxy(null)
        updateTile()
        runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
        val effectiveStopStartId = maxOf(stopStartId, pendingStopStartId)
        if (effectiveStopStartId > 0) {
            stopSelfResult(effectiveStopStartId)
        } else {
            stopSelf()
        }
    }

    private suspend fun stopStage(name: String, action: suspend () -> Unit) {
        val startedAt = SystemClock.elapsedRealtime()
        runCatching { action() }
            .onFailure { Log.w(TAG, "VPN stop stage failed: $name", it) }
        Log.i(TAG, "VPN stop stage $name completed in ${SystemClock.elapsedRealtime() - startedAt} ms")
    }

    private fun updateTile() {
        runCatching {
            val component = ComponentName(this, VpnTileService::class.java)
            TileService.requestListeningState(this, component)
        }
    }

    private fun randomTunAddress(): String {
        // 10.x.y.z/30, x∈[8..255], y∈[0..255], z∈{1,5,9,...} — aligned to /30, odd → portal=z+1
        val rng = java.security.SecureRandom()
        val x = rng.nextInt(248) + 8
        val y = rng.nextInt(256)
        val zBase = rng.nextInt(63) * 4 + 1
        return "10.$x.$y.$zBase"
    }

    private fun neighborAddress(addr: String): String {
        val parts = addr.split('.').map { it.toInt() }.toMutableList()
        parts[3] = parts[3] + 1
        return parts.joinToString(".")
    }

    /** Returns the base address for addDnsServer from CIDR fake-ip-range like "198.18.0.1/16". */
    private fun fakeIpAnchor(cidr: String): String {
        return cidr.substringBefore('/').trim().ifBlank { "198.18.0.1" }
    }

    private fun startTrafficPolling() {
        trafficJob?.cancel()
        trafficJob = scope.launch {
            val nm = getSystemService(NotificationManager::class.java)
            var lastProxyRead = 0L
            var lastProxy: String? = null
            while (isActive) {
                val powerMode = powerSaveMonitor?.mode ?: PowerSaveMode.ACTIVE
                val hasUi = powerMode == PowerSaveMode.ACTIVE && callbacks.registeredCallbackCount > 0
                if (hasUi) {
                    val now = runCatching { Clash.queryTrafficNowBytes() }.getOrDefault(0L)
                    ClashState.setTraffic(now)
                }
                val elapsed = android.os.SystemClock.elapsedRealtime()
                if (powerMode != PowerSaveMode.IDLE &&
                    elapsed - lastProxyRead >= TrafficPollingPolicy.proxyIntervalMillis(hasUi, powerMode)) {
                    lastProxyRead = elapsed
                    val proxy = runCatching {
                        val first = Clash.queryGroupNames(true).firstOrNull()
                        first?.let { Clash.queryGroup(it)?.now }
                    }.getOrNull()
                    if (proxy != lastProxy) {
                        lastProxy = proxy
                        ClashState.setActiveProxy(proxy)
                        nm.notify(NOTIFICATION_ID, buildNotification(proxy))
                    }
                }
                val delayMillis = TrafficPollingPolicy.delayMillis(hasUi, powerMode)
                if (delayMillis == null) {
                    trafficWakeup.receive()
                } else {
                    kotlinx.coroutines.withTimeoutOrNull(delayMillis) { trafficWakeup.receive() }
                }
            }
        }
    }

    override fun onRevoke() {
        requestStop()
    }

    override fun onDestroy() {
        networkJob?.cancel()
        powerSaveMonitor?.close()
        powerSaveMonitor = null
        trafficJob?.cancel()
        startJob?.cancel()
        stopJob?.cancel()
        wapSession?.close()
        wapSession = null
        runCatching { com.github.kr328.clash.core.bridge.Bridge.nativeStopTun() }
        callbacks.kill()
        logCallbacks.kill()
        scope.cancel()
        super.onDestroy()
        com.cheezy.freedom.diagnostics.CrashReporting.stage("SERVICE_DESTROY", serviceActive = false)
    }

    private fun isRequestedRunning(): Boolean =
        getSharedPreferences(STATE_PREFS, MODE_PRIVATE).getBoolean(KEY_REQUESTED_RUNNING, false)

    private fun setRequestedRunning(value: Boolean) {
        getSharedPreferences(STATE_PREFS, MODE_PRIVATE)
            .edit()
            .putBoolean(KEY_REQUESTED_RUNNING, value)
            .commit()
    }

    private fun startForegroundCompat() {
        val notification = buildNotification(null)
        if (Build.VERSION.SDK_INT >= 34) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
    }

    private fun buildNotification(activeProxy: String?): Notification {
        val openMain = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val stopIntent = PendingIntent.getService(
            this, 1,
            Intent(this, ClashVpnService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val text = activeProxy?.let { getString(R.string.notif_active_rule, it) }
            ?: getString(R.string.notif_vpn_active)
        return Notification.Builder(this, CHANNEL_ID)
            .setContentTitle(getString(R.string.app_name))
            .setContentText(text)
            .setSmallIcon(R.drawable.ic_tile)
            .setContentIntent(openMain)
            .addAction(0, getString(R.string.notif_stop), stopIntent)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .build()
    }

    private fun ensureChannel() {
        val nm = getSystemService(NotificationManager::class.java)
        if (nm.getNotificationChannel(CHANNEL_ID) == null) {
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_ID, "VPN", NotificationManager.IMPORTANCE_LOW)
            )
        }
    }

    companion object {
        private const val TAG = "ClashVpnService"
        private const val CHANNEL_ID = "cheezy.vpn"
        private const val NOTIFICATION_ID = 7
        private const val STATE_PREFS = "cheezy.vpn.state"
        private const val KEY_REQUESTED_RUNNING = "requested_running"

        const val ACTION_STOP = "com.cheezy.freedom.action.STOP"

        private const val VPN_MTU = 9000
        private const val VPN_ADDRESS_V6 = "fdfe:dcba:9876::1"
        private const val VPN_DNS = "1.1.1.1"

        private const val EXTRA_AC_ENABLED = "extra.ac_enabled"
        private const val EXTRA_AC_FORCE_INCLUDED = "extra.ac_force_included"
        private const val EXTRA_AC_FORCE_EXCLUDED = "extra.ac_force_excluded"
        private const val EXTRA_ACTIVE_DIR = "extra.active_dir"
        private const val EXTRA_SELECTIONS_JSON = "extra.selections_json"
        private const val EXTRA_LOCAL_PROXY_ENABLED = "extra.local_proxy_enabled"
        private const val EXTRA_WAP_MODE = "extra.wap_mode"
        private const val EXTRA_WAP_HOST = "extra.wap_host"
        private const val EXTRA_WAP_PORT = "extra.wap_port"
        private const val EXTRA_WAP_USERNAME = "extra.wap_username"
        private const val EXTRA_WAP_PASSWORD = "extra.wap_password"
        private const val EXTRA_SUBSCRIPTION_HOST = "extra.subscription_host"

        private fun parseSelectionsJson(json: String): Map<String, String> =
            runCatching {
                val obj = JSONObject(json)
                buildMap {
                    obj.keys().forEach { key -> put(key, obj.getString(key)) }
                }
            }.getOrDefault(emptyMap())

        private fun selectionsToJson(map: Map<String, String>): String {
            val obj = JSONObject()
            map.forEach { (k, v) -> obj.put(k, v) }
            return obj.toString()
        }

        fun start(context: Context) {
            ClashRemoteManager.startVpn(context)
        }

        internal fun startNow(context: Context) {
            // Read AC settings + selections + active profile dir in the calling (main) process —
            // its SharedPreferences cache is always up-to-date. The :vpn process has a separate
            // cache that may be stale.
            val acEnabled = ConfigManager.isAccessControlEnabled(context)
            val forceIncluded = if (acEnabled) ConfigManager.getUserForceIncluded(context) else emptySet()
            val forceExcluded = if (acEnabled) ConfigManager.getUserForceExcluded(context) else emptySet()
            val selections = ConfigManager.getSavedSelections(context)
            val wap = WapSettingsStore.load(context)
            val subscriptionHost = ProfileStore.active(context)?.url
                ?.let { runCatching { URL(it).host }.getOrNull() }

            val intent = Intent(context, ClashVpnService::class.java).apply {
                putExtra(EXTRA_AC_ENABLED, acEnabled)
                putExtra(EXTRA_AC_FORCE_INCLUDED, forceIncluded.toTypedArray())
                putExtra(EXTRA_AC_FORCE_EXCLUDED, forceExcluded.toTypedArray())
                putExtra(EXTRA_ACTIVE_DIR, ProfileStore.activeDir(context).absolutePath)
                putExtra(EXTRA_SELECTIONS_JSON, selectionsToJson(selections))
                putExtra(EXTRA_LOCAL_PROXY_ENABLED, ConfigOverrideManager.isEnabled(context, LocalProxyOverride.id))
                putExtra(EXTRA_WAP_MODE, wap.mode.name)
                putExtra(EXTRA_WAP_HOST, wap.host)
                putExtra(EXTRA_WAP_PORT, wap.port)
                putExtra(EXTRA_WAP_USERNAME, wap.username)
                putExtra(EXTRA_WAP_PASSWORD, wap.password)
                putExtra(EXTRA_SUBSCRIPTION_HOST, subscriptionHost)
            }
            if (Build.VERSION.SDK_INT >= 26) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            ClashRemoteManager.requestStop(context)
        }
    }
}
