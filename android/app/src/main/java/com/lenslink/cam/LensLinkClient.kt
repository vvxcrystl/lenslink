package com.lenslink.cam

import android.annotation.SuppressLint
import android.util.Log
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.security.SecureRandom
import java.security.cert.X509Certificate
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import javax.net.ssl.HostnameVerifier
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManager
import javax.net.ssl.X509TrustManager

enum class ConnectionState { DISCONNECTED, CONNECTING, CONNECTED, RECONNECTING }

/**
 * OkHttp WebSocket client for the LensLink hub.
 *
 * - Default endpoint is the USB ADB tunnel `ws://127.0.0.1:4748/ws`
 *   (run `adb reverse tcp:4748 tcp:4748` on the desktop).
 * - Reconnects automatically with exponential backoff (1s, 2s, 4s, 8s, then 10s)
 *   after any unexpected close, handshake failure, or handshake timeout.
 * - Sends `hello` (role `camera`, kind `android-native`) on every open, with a fresh
 *   payload from [helloProvider] so the current [CameraCapabilities] are always announced.
 * - Reports [ConnectionState.CONNECTED] and accepts binary frames only after the hub
 *   replies with a `welcome` JSON message. A server `error` (for example a rejected PIN)
 *   disconnects cleanly instead of reconnecting.
 * - When [allowSelfSignedTls] is true, `wss://` connections accept self-signed
 *   certificates and skip hostname verification. This is meant for a desktop hub on
 *   the local LAN; leave it off for public endpoints.
 */
class LensLinkClient(
    private val listener: Listener,
    private val allowSelfSignedTls: Boolean = false,
) {
    interface Listener {
        fun onConnectionState(state: ConnectionState, detail: String)
        fun onMessage(text: String)
        fun onBinaryMessage(bytes: ByteArray) {}
        fun onKeyframeRequest() {}
    }

    private val lock = Any()
    private var shouldReconnect = false
    private var generation = 0
    private var url: String? = null
    private var helloProvider: (() -> String)? = null
    private var socket: WebSocket? = null
    private var isOpen = false
    private var welcomed = false
    private var reconnectAttempt = 0
    private var pendingReconnect: ScheduledFuture<*>? = null
    private val scheduler: ScheduledExecutorService =
        Executors.newSingleThreadScheduledExecutor { runnable ->
            Thread(runnable, "lenslink-ws-reconnect").apply { isDaemon = true }
        }

    private val httpClient: OkHttpClient by lazy { buildHttpClient(allowSelfSignedTls) }

    val isConnected: Boolean
        get() = synchronized(lock) { isOpen && welcomed && socket != null }

    /**
     * Starts (or restarts) the connection. Returns false if [endpoint] is not a valid
     * ws:// or wss:// URL; in that case the previous connection is left disconnected.
     */
    fun connect(endpoint: String, pin: String?, helloProvider: () -> String): Boolean {
        val normalized = endpoint.trim()
        if (!normalized.startsWith("ws://", ignoreCase = true) &&
            !normalized.startsWith("wss://", ignoreCase = true)
        ) {
            return false
        }
        try {
            Request.Builder().url(normalized).build()
        } catch (_: IllegalArgumentException) {
            return false
        }

        val previous: WebSocket?
        val previousWasOpen: Boolean
        val gen: Int
        synchronized(lock) {
            previous = socket
            previousWasOpen = isOpen
            socket = null
            isOpen = false
            welcomed = false
            pendingReconnect?.cancel(false)
            pendingReconnect = null
            shouldReconnect = true
            generation += 1
            gen = generation
            url = normalized
            reconnectAttempt = 0
            this.helloProvider = helloProvider
        }
        if (previous != null) {
            if (previousWasOpen) previous.close(1000, "Replaced") else previous.cancel()
        }
        notifyState(ConnectionState.CONNECTING, normalized)
        openSocket(gen)
        return true
    }

    /** Stops reconnecting and closes the current socket. The client stays reusable. */
    fun disconnect() {
        val previous: WebSocket?
        val previousWasOpen: Boolean
        synchronized(lock) {
            shouldReconnect = false
            generation += 1
            pendingReconnect?.cancel(false)
            pendingReconnect = null
            previous = socket
            previousWasOpen = isOpen
            socket = null
            isOpen = false
            welcomed = false
            reconnectAttempt = 0
        }
        if (previous != null) {
            if (previousWasOpen) previous.close(1000, "Client disconnect") else previous.cancel()
        }
        notifyState(ConnectionState.DISCONNECTED, "")
    }

    /** Permanently shuts the client down (disconnects and releases the reconnect thread). */
    fun shutdown() {
        disconnect()
        scheduler.shutdownNow()
    }

    fun sendText(text: String): Boolean {
        val ws = synchronized(lock) { if (isOpen) socket else null } ?: return false
        return try {
            ws.send(text)
        } catch (e: Exception) {
            Log.w(TAG, "sendText failed", e)
            false
        }
    }

    fun sendBinary(frame: ByteArray): Boolean {
        val ws = synchronized(lock) { if (isOpen && welcomed) socket else null } ?: return false
        return try {
            ws.send(frame.toByteString())
        } catch (e: Exception) {
            Log.w(TAG, "sendBinary failed", e)
            false
        }
    }

    // ---------------------------------------------------------------------
    // Connection internals
    // ---------------------------------------------------------------------

    private fun openSocket(gen: Int) {
        val request: Request
        synchronized(lock) {
            if (gen != generation || !shouldReconnect) return
            val currentUrl = url ?: return
            request = try {
                Request.Builder().url(currentUrl).build()
            } catch (e: IllegalArgumentException) {
                shouldReconnect = false
                return
            }
        }

        val ws = httpClient.newWebSocket(request, SocketListener(gen))
        val accepted = synchronized(lock) {
            if (gen != generation || !shouldReconnect) {
                false
            } else {
                // onOpen may have already stored this socket on a fast handshake.
                if (socket !== ws) {
                    socket = ws
                    isOpen = false
                    welcomed = false
                }
                true
            }
        }
        if (!accepted) {
            ws.cancel()
            return
        }

        val needsWatchdog = synchronized(lock) {
            gen == generation && shouldReconnect && socket === ws && !isOpen
        }
        if (needsWatchdog) {
            try {
                scheduler.schedule({
                    val stale = synchronized(lock) { gen == generation && socket === ws && !isOpen }
                    if (stale) {
                        Log.w(TAG, "WebSocket handshake timed out; cancelling socket")
                        ws.cancel()
                    }
                }, HANDSHAKE_TIMEOUT_MS, TimeUnit.MILLISECONDS)
            } catch (_: Exception) {
                // Scheduler already shut down.
            }
        }
    }

    private fun handleDisconnect(gen: Int, ws: WebSocket, reason: String) {
        var retryMessage: String? = null
        synchronized(lock) {
            if (gen != generation || !shouldReconnect) return
            // Ignore stray callbacks from a socket that has already been replaced.
            if (socket != null && socket !== ws) return
            if (socket == null && pendingReconnect != null) return
            socket = null
            isOpen = false
            welcomed = false
            reconnectAttempt += 1
            val delayMs = backoffMs(reconnectAttempt)
            pendingReconnect?.cancel(false)
            val task = Runnable {
                val proceed = synchronized(lock) {
                    gen == generation && shouldReconnect && !isOpen
                }
                if (proceed) openSocket(gen)
            }
            pendingReconnect = scheduler.schedule(task, delayMs, TimeUnit.MILLISECONDS)
            val seconds = if (delayMs % 1000L == 0L) "${delayMs / 1000}s" else String.format(java.util.Locale.US, "%.1fs", delayMs / 1000.0)
            retryMessage = "$reason — retrying in $seconds"
        }
        retryMessage?.let { notifyState(ConnectionState.RECONNECTING, it) }
    }

    /** Server sent an error (for example a bad PIN): close cleanly and stop reconnecting. */
    private fun rejectFromServer(gen: Int, webSocket: WebSocket, detail: String) {
        synchronized(lock) {
            if (gen != generation || !shouldReconnect) return
            shouldReconnect = false
            generation += 1
            pendingReconnect?.cancel(false)
            pendingReconnect = null
            if (socket === webSocket) {
                socket = null
                isOpen = false
                welcomed = false
            }
        }
        try {
            webSocket.close(1000, "Server rejected connection")
        } catch (_: Exception) {
            webSocket.cancel()
        }
        notifyState(ConnectionState.DISCONNECTED, detail)
    }

    private fun backoffMs(attempt: Int): Long = when (attempt) {
        1 -> 1_000L
        2 -> 2_000L
        3 -> 4_000L
        4 -> 8_000L
        else -> 10_000L
    }

    private fun notifyState(state: ConnectionState, detail: String) {
        try {
            listener.onConnectionState(state, detail)
        } catch (e: Exception) {
            Log.w(TAG, "Listener failed on state $state", e)
        }
    }

    private inner class SocketListener(private val gen: Int) : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            var accepted = false
            var hello: String? = null
            synchronized(lock) {
                if (gen == generation && shouldReconnect && (socket == null || socket === webSocket)) {
                    socket = webSocket
                    isOpen = true
                    welcomed = false
                    reconnectAttempt = 0
                    hello = try {
                        helloProvider?.invoke()
                    } catch (e: Exception) {
                        Log.w(TAG, "helloProvider failed", e)
                        null
                    }
                    accepted = true
                }
            }
            if (!accepted) {
                webSocket.close(1000, "Superseded")
                return
            }
            // Transport is open, but stay in CONNECTING until the hub sends "welcome".
            notifyState(ConnectionState.CONNECTING, "Awaiting welcome from desktop hub…")
            if (hello != null && !webSocket.send(hello!!)) {
                Log.w(TAG, "Failed to enqueue hello")
            }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            val current = synchronized(lock) { gen == generation && shouldReconnect }
            if (!current) return
            val json = try {
                JSONObject(text)
            } catch (_: Exception) {
                null
            }
            val type = json?.optString("type").orEmpty()
            if (type == Protocol.MSG_KEYFRAME_REQUEST) {
                try {
                    listener.onKeyframeRequest()
                } catch (e: Exception) {
                    Log.w(TAG, "Listener failed on keyframe request", e)
                }
            }
            if (type == "error") {
                val message = json?.optString("message").orEmpty().ifBlank {
                    "Desktop hub rejected the connection"
                }
                try {
                    listener.onMessage(text)
                } catch (e: Exception) {
                    Log.w(TAG, "Listener failed on message", e)
                }
                rejectFromServer(gen, webSocket, message)
                return
            }
            if (type == "welcome") {
                var nowConnected = false
                var connectedUrl = ""
                synchronized(lock) {
                    if (gen == generation && shouldReconnect && isOpen && socket === webSocket && !welcomed) {
                        welcomed = true
                        nowConnected = true
                        connectedUrl = url.orEmpty()
                    }
                }
                if (nowConnected) notifyState(ConnectionState.CONNECTED, connectedUrl)
            }
            try {
                listener.onMessage(text)
            } catch (e: Exception) {
                Log.w(TAG, "Listener failed on message", e)
            }
        }

        override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
            val current = synchronized(lock) { gen == generation && shouldReconnect }
            if (!current) return
            try {
                listener.onBinaryMessage(bytes.toByteArray())
            } catch (e: Exception) {
                Log.w(TAG, "Listener failed on binary message", e)
            }
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            // Acknowledge the server's close frame; onClosed (or onFailure) follows.
            webSocket.close(code, null)
        }

        override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
            val suffix = if (reason.isNotBlank()) ": $reason" else ""
            handleDisconnect(gen, webSocket, "Connection closed ($code$suffix)")
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            val httpSuffix = response?.let { " (HTTP ${it.code})" }.orEmpty()
            val message = t.message?.takeIf { it.isNotBlank() } ?: t.javaClass.simpleName
            try {
                response?.close()
            } catch (_: Exception) {
                // Already closed.
            }
            handleDisconnect(gen, webSocket, "$message$httpSuffix")
        }
    }

    companion object {
        private const val TAG = "LensLinkClient"
        private const val HANDSHAKE_TIMEOUT_MS = 12_000L

        // Trust-all is opt-in via allowSelfSignedTls and exists only so the desktop hub's
        // local self-signed wss:// certificate works on a LAN. Default connections use the
        // platform trust store and normal hostname verification.
        @SuppressLint("CustomX509TrustManager")
        private fun buildHttpClient(trustSelfSigned: Boolean): OkHttpClient {
            val builder = OkHttpClient.Builder()
                .connectTimeout(10, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS) // WebSocket reads stay open until closed.
                .writeTimeout(15, TimeUnit.SECONDS)
                .pingInterval(20, TimeUnit.SECONDS)
                .retryOnConnectionFailure(true)
            if (trustSelfSigned) {
                try {
                    val trustAll = object : X509TrustManager {
                        override fun checkClientTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit
                        override fun checkServerTrusted(chain: Array<out X509Certificate>?, authType: String?) = Unit
                        override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()
                    }
                    val sslContext = SSLContext.getInstance("TLS")
                    sslContext.init(null, arrayOf<TrustManager>(trustAll), SecureRandom())
                    builder.sslSocketFactory(sslContext.socketFactory, trustAll)
                    builder.hostnameVerifier(HostnameVerifier { _, _ -> true })
                } catch (e: Exception) {
                    Log.w(TAG, "Could not enable self-signed TLS trust; using system defaults", e)
                }
            }
            return builder.build()
        }
    }
}
