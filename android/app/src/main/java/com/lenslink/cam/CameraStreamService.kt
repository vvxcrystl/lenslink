package com.lenslink.cam

import android.Manifest
import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.ImageFormat
import android.graphics.Rect
import android.graphics.YuvImage
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CaptureRequest
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import android.util.Range
import android.util.Size
import androidx.camera.camera2.interop.Camera2CameraInfo
import androidx.camera.camera2.interop.Camera2Interop
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.SurfaceRequest
import androidx.camera.core.UseCase
import androidx.camera.core.ZoomState
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.LifecycleService
import androidx.lifecycle.Observer
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import kotlin.math.abs
import kotlin.math.roundToInt

/** UI-facing snapshot of the streaming service. */
data class StreamUiState(
    val running: Boolean = false,
    val connected: Boolean = false,
    val connectionState: ConnectionState = ConnectionState.DISCONNECTED,
    val statusDetail: String = "Idle",
    val endpoint: String = Protocol.DEFAULT_WS_URL,
    val controls: CameraControls = CameraControls(),
    val capabilities: CameraCapabilities? = null,
    val audioLevel: Float = 0f,
    val audioPermitted: Boolean = false,
    val framesSent: Long = 0L,
    val lastError: String? = null,
)

/** Process-wide state observed by [MainActivity]. */
object StreamState {
    private val _state = MutableStateFlow(StreamUiState())
    val state: StateFlow<StreamUiState> = _state.asStateFlow()

    internal fun update(transform: (StreamUiState) -> StreamUiState) {
        _state.update(transform)
    }
}

/**
 * Foreground service that keeps the camera (and optionally the microphone) streaming
 * to the LensLink hub while the app is backgrounded or the screen is off.
 *
 * Pipeline: CameraX [Preview] -> zero-copy GPU surface -> hardware [H264Encoder]
 * (MediaCodec AVC High profile, Annex-B with SPS+PPS before every IDR) -> LensLink
 * binary frame 0x03 -> WebSocket. If MediaCodec init fails, falls back to
 * [ImageAnalysis] (YUV_420_888, KEEP_ONLY_LATEST) -> NV21 -> single-pass rotation
 * transform -> [YuvImage] JPEG -> binary frame 0x01. Audio comes from [AudioStreamer]
 * as 0x02 frames.
 *
 * Hardware controls applied through CameraX: lens (front/back or pinned deviceId),
 * resolution/fps (rebind), JPEG quality, zoom, torch, exposure compensation.
 * Desktop-side fields (mirrorX, flipY, brightness, contrast, saturation, audioGain,
 * audioMuted) are forwarded to the hub and applied there once, not on-device.
 * focusMode/focusDistance, whiteBalanceMode/colorTemperature, sharpness, lowLightBoost
 * and gridOverlay are accepted and stored so hub state stays consistent, but are not
 * applied on-device by this client.
 */
// Camera2CameraInfo is CameraX's opt-in interop, used here only to list lenses and detect
// autofocus support. The opt-in marker is androidx.annotation.RequiresOptIn, which lint
// enforces while the Kotlin compiler does not, so lint is silenced at class scope.
@SuppressLint("UnsafeOptInUsageError")
class CameraStreamService : LifecycleService() {

    companion object {
        private const val TAG = "LensLinkService"
        const val ACTION_START = "com.lenslink.cam.action.START"
        const val ACTION_STOP = "com.lenslink.cam.action.STOP"
        const val ACTION_APPLY_CONTROLS = "com.lenslink.cam.action.APPLY_CONTROLS"
        const val EXTRA_URL = "url"
        const val EXTRA_PIN = "pin"
        const val EXTRA_ALLOW_SELF_SIGNED_TLS = "allow_self_signed_tls"
        const val EXTRA_PATCH = "patch"
        private const val CHANNEL_ID = "lenslink_stream"
        private const val NOTIFICATION_ID = 4748
    }

    private val mainHandler = Handler(Looper.getMainLooper())

    // Written on the main thread; read from the camera analyzer and audio threads via the volatile.
    @Volatile
    private var client: LensLinkClient? = null
    private var audio: AudioStreamer? = null
    private var cameraExecutor: ExecutorService? = null
    @Volatile
    private var encoder = Nv21FrameEncoder()

    private var cameraProvider: ProcessCameraProvider? = null
    private var providerRequested = false
    private var camera: Camera? = null
    private var preview: Preview? = null
    private var analysis: ImageAnalysis? = null
    private var wakeLock: PowerManager.WakeLock? = null

    private val encoderLock = Any()
    @Volatile
    private var h264Encoder: H264Encoder? = null
    @Volatile
    private var jpegFallback = false

    @Volatile
    private var controls = CameraControls()
    @Volatile
    private var capabilities: CameraCapabilities? = null
    @Volatile
    private var running = false
    @Volatile
    private var session = 0

    private var audioPermitted = false
    private var foregroundWithMic = false
    @Volatile
    private var framesSent = 0L
    @Volatile
    private var lastFramesPublishNs = 0L

    private val zoomObserver = Observer<ZoomState> { zoom ->
        if (!running) return@Observer
        val current = capabilities
        val min = zoom.minZoomRatio.toDouble()
        val max = zoom.maxZoomRatio.toDouble()
        if (current == null || current.zoomMin != min || current.zoomMax != max) {
            updateCapabilities()
            applyZoom(controls.zoom)
        }
    }

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        when (intent?.action) {
            ACTION_START -> handleStart(intent)
            ACTION_STOP -> stopStreaming()
            ACTION_APPLY_CONTROLS -> {
                val patch = intent.getStringExtra(EXTRA_PATCH)?.let {
                    try {
                        JSONObject(it)
                    } catch (_: Exception) {
                        null
                    }
                }
                if (patch != null && running) {
                    handleLocalPatch(patch)
                } else if (!running) {
                    stopSelf()
                }
            }
            else -> if (!running) stopSelf()
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        val wasRunning = running
        releaseResources()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        StreamState.update {
            it.copy(
                running = false,
                connected = false,
                connectionState = ConnectionState.DISCONNECTED,
                statusDetail = if (wasRunning) "Stopped" else it.statusDetail,
                controls = it.controls.copy(blackoutScreen = false, torch = false),
                audioLevel = 0f,
            )
        }
        super.onDestroy()
    }

    // ---------------------------------------------------------------------
    // Start / stop
    // ---------------------------------------------------------------------

    private fun handleStart(intent: Intent) {
        if (running) return

        val url = intent.getStringExtra(EXTRA_URL)?.trim().orEmpty().ifEmpty { Protocol.DEFAULT_WS_URL }
        val pin = intent.getStringExtra(EXTRA_PIN)?.trim()?.takeIf { it.isNotEmpty() }
        val allowSelfSigned = intent.getBooleanExtra(EXTRA_ALLOW_SELF_SIGNED_TLS, false)

        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            StreamState.update {
                it.copy(
                    running = false,
                    connectionState = ConnectionState.DISCONNECTED,
                    statusDetail = "Idle",
                    lastError = "Camera permission is required to stream.",
                )
            }
            stopSelf()
            return
        }

        audioPermitted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        controls = CameraControls().let { if (audioPermitted) it else it.copy(audioEnabled = false) }
        capabilities = null
        framesSent = 0
        lastFramesPublishNs = 0L
        encoder = Nv21FrameEncoder()
        jpegFallback = false
        foregroundWithMic = false
        val wantsMic = controls.audioEnabled && audioPermitted

        // Enter the foreground immediately; Android requires this within 5s of startForegroundService.
        try {
            startInForeground(wantsMic)
        } catch (e: Exception) {
            Log.e(TAG, "startForeground failed", e)
            StreamState.update {
                it.copy(
                    running = false,
                    connectionState = ConnectionState.DISCONNECTED,
                    statusDetail = "Idle",
                    lastError = "Could not start foreground service: ${e.message ?: e.javaClass.simpleName}",
                )
            }
            stopSelf()
            return
        }

        running = true
        session += 1
        val mySession = session
        acquireWakeLock()
        cameraExecutor = Executors.newSingleThreadExecutor { runnable ->
            Thread(runnable, "lenslink-camera").apply { isDaemon = true }
        }

        StreamState.update {
            StreamUiState(
                running = true,
                connected = false,
                connectionState = ConnectionState.CONNECTING,
                statusDetail = "Connecting to $url",
                endpoint = url,
                controls = controls,
                capabilities = null,
                audioLevel = 0f,
                audioPermitted = audioPermitted,
                framesSent = 0,
                lastError = null,
            )
        }
        updateNotification()

        val streamer = AudioStreamer(
            context = applicationContext,
            onFrame = { frame ->
                if (running && session == mySession) client?.sendBinary(frame)
            },
            onLevel = { level ->
                mainHandler.post {
                    if (running && session == mySession) {
                        StreamState.update { it.copy(audioLevel = level) }
                    }
                }
            },
            onError = { message ->
                mainHandler.post {
                    if (running && session == mySession) {
                        StreamState.update { it.copy(lastError = message) }
                    }
                }
            },
        ).apply {
            noiseSuppression = controls.noiseSuppression
            enabled = wantsMic
        }
        audio = streamer
        streamer.start()

        val wsClient = LensLinkClient(
            listener = object : LensLinkClient.Listener {
                override fun onConnectionState(state: ConnectionState, detail: String) {
                    mainHandler.post {
                        if (running && session == mySession) onClientState(state, detail)
                    }
                }

                override fun onMessage(text: String) {
                    mainHandler.post {
                        if (running && session == mySession) handleServerMessage(text)
                    }
                }

                override fun onKeyframeRequest() {
                    mainHandler.post {
                        if (running && session == mySession) h264Encoder?.requestKeyFrame()
                    }
                }
            },
            allowSelfSignedTls = allowSelfSigned,
        )
        client = wsClient
        val started = wsClient.connect(url, pin) { Protocol.helloMessage(pin, capabilities) }
        if (!started) {
            failAndStop("Connection URL must be a valid ws:// or wss:// address.")
            return
        }

        ensureCameraProvider()
    }

    private fun stopStreaming() {
        releaseResources()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        StreamState.update {
            it.copy(
                running = false,
                connected = false,
                connectionState = ConnectionState.DISCONNECTED,
                statusDetail = "Idle",
                controls = it.controls.copy(blackoutScreen = false, torch = false),
                audioLevel = 0f,
                framesSent = 0,
                lastError = null,
            )
        }
        stopSelf()
    }

    private fun failAndStop(message: String) {
        Log.w(TAG, message)
        releaseResources()
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        StreamState.update {
            it.copy(
                running = false,
                connected = false,
                connectionState = ConnectionState.DISCONNECTED,
                statusDetail = "Idle",
                controls = it.controls.copy(blackoutScreen = false, torch = false),
                audioLevel = 0f,
                lastError = message,
            )
        }
        stopSelf()
    }

    /** Releases camera, socket, audio, executor and wake lock. Safe to call repeatedly. */
    private fun releaseResources() {
        running = false
        session += 1
        val oldClient = client
        client = null
        oldClient?.shutdown()
        val oldAudio = audio
        audio = null
        oldAudio?.stop()
        val oldCamera = camera
        camera = null
        if (oldCamera != null) {
            try {
                oldCamera.cameraInfo.zoomState.removeObserver(zoomObserver)
            } catch (_: Exception) {
                // Camera already released.
            }
        }
        try {
            analysis?.clearAnalyzer()
        } catch (_: Exception) {
            // Already unbound.
        }
        analysis = null
        preview = null
        try {
            cameraProvider?.unbindAll()
        } catch (_: Exception) {
            // Provider already shut down.
        }
        stopH264Encoder()
        cameraProvider = null
        providerRequested = false
        cameraExecutor?.shutdownNow()
        cameraExecutor = null
        releaseWakeLock()
        mainHandler.removeCallbacksAndMessages(null)
        capabilities = null
    }

    // ---------------------------------------------------------------------
    // WebSocket callbacks (main thread)
    // ---------------------------------------------------------------------

    private fun onClientState(state: ConnectionState, detail: String) {
        val status = when (state) {
            ConnectionState.CONNECTED -> "Live — paired with desktop hub"
            ConnectionState.CONNECTING -> "Connecting to ${StreamState.state.value.endpoint}…"
            ConnectionState.RECONNECTING -> detail.ifBlank { "Reconnecting…" }
            ConnectionState.DISCONNECTED -> detail.ifBlank { "Disconnected" }
        }
        StreamState.update {
            it.copy(
                connected = state == ConnectionState.CONNECTED,
                connectionState = state,
                statusDetail = status,
            )
        }
        if (state == ConnectionState.CONNECTED) {
            capabilities?.let { caps ->
                client?.sendText(Protocol.capabilitiesMessage(caps))
            }
        }
        updateNotification()
    }

    private fun handleServerMessage(text: String) {
        val msg = try {
            JSONObject(text)
        } catch (_: Exception) {
            return
        }
        when (msg.optString("type")) {
            "ping" -> {
                val ts = msg.optLong("ts", System.currentTimeMillis())
                client?.sendText(Protocol.pongMessage(ts))
            }
            "controls:update" -> {
                val patch = msg.optJSONObject("patch") ?: return
                commitControls(controls.withPatch(patch))
            }
            "welcome", "state" -> {
                val serverControls = msg.optJSONObject("state")?.optJSONObject("controls") ?: return
                commitControls(CameraControls.fromJson(serverControls))
            }
            "error" -> {
                StreamState.update {
                    it.copy(lastError = msg.optString("message", "Desktop hub reported an error").ifBlank { "Desktop hub reported an error" })
                }
            }
        }
    }

    private fun handleLocalPatch(patch: JSONObject) {
        if (!running) return
        client?.sendText(Protocol.controlsUpdateMessage(patch))
        commitControls(controls.withPatch(patch))
    }

    /** Applies a new controls snapshot locally and pushes the hardware deltas to the camera/audio. */
    private fun commitControls(updated: CameraControls) {
        val previous = controls
        if (updated == previous) {
            StreamState.update { it.copy(controls = updated) }
            return
        }
        controls = updated
        StreamState.update { it.copy(controls = updated) }
        if (!running) return

        val needsRebind = previous.facing != updated.facing ||
            previous.deviceId != updated.deviceId ||
            previous.resolution != updated.resolution ||
            previous.fps != updated.fps
        if (needsRebind) {
            scheduleBind()
        } else {
            if (previous.zoom != updated.zoom) applyZoom(updated.zoom)
            if (previous.torch != updated.torch) applyTorch(updated.torch)
            if (previous.exposureCompensation != updated.exposureCompensation) {
                applyExposure(updated.exposureCompensation)
            }
            if (previous.bitrateMbps != updated.bitrateMbps) {
                h264Encoder?.setBitrate(updated.bitrateMbps)
            }
        }

        if (previous.audioEnabled != updated.audioEnabled ||
            previous.noiseSuppression != updated.noiseSuppression
        ) {
            applyAudio(updated)
        }
    }

    // ---------------------------------------------------------------------
    // CameraX
    // ---------------------------------------------------------------------

    private fun ensureCameraProvider() {
        if (cameraProvider != null || providerRequested || !running) return
        providerRequested = true
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            if (!running) return@addListener
            try {
                cameraProvider = future.get()
            } catch (e: Exception) {
                providerRequested = false
                failAndStop("Camera provider unavailable: ${e.message ?: e.javaClass.simpleName}")
                return@addListener
            }
            bindCamera(controls)
        }, ContextCompat.getMainExecutor(this))
    }

    private fun scheduleBind() {
        if (cameraProvider == null) {
            ensureCameraProvider()
        } else {
            bindCamera(controls)
        }
    }

    private fun listLenses(provider: ProcessCameraProvider): List<LensInfo> {
        val infos = try {
            provider.availableCameraInfos
        } catch (_: Throwable) {
            emptyList()
        }
        val raw = mutableListOf<LensInfo>()
        for (info in infos) {
            val camera2 = try {
                Camera2CameraInfo.from(info)
            } catch (_: Throwable) {
                continue
            }
            val facingCode = try {
                camera2.getCameraCharacteristic(CameraCharacteristics.LENS_FACING)
            } catch (_: Throwable) {
                null
            }
            val facing = if (facingCode == CameraCharacteristics.LENS_FACING_FRONT) "user" else "environment"
            raw.add(LensInfo(deviceId = camera2.cameraId, label = "", facing = facing))
        }
        val perFacing = raw.groupingBy { it.facing }.eachCount()
        return raw.map { lens ->
            val base = if (lens.facing == "user") "Front camera" else "Back camera"
            val label = if ((perFacing[lens.facing] ?: 0) > 1) "$base (${lens.deviceId})" else base
            lens.copy(label = label)
        }
    }

    private fun resolveSelector(provider: ProcessCameraProvider, requested: CameraControls): CameraSelector {
        val wantedId = requested.deviceId?.takeIf { it.isNotBlank() }
        if (wantedId != null && listLenses(provider).any { it.deviceId == wantedId }) {
            return CameraSelector.Builder()
                .addCameraFilter { cameraInfos ->
                    cameraInfos.filter { info ->
                        try {
                            Camera2CameraInfo.from(info).cameraId == wantedId
                        } catch (_: Throwable) {
                            false
                        }
                    }
                }
                .build()
        }
        return if (requested.facing == "user") CameraSelector.DEFAULT_FRONT_CAMERA else CameraSelector.DEFAULT_BACK_CAMERA
    }

    private fun bindCamera(requested: CameraControls) {
        val provider = cameraProvider ?: return
        val executor = cameraExecutor ?: return
        if (!running) return

        // Unbind the previous use case before rebinding so lens/resolution changes
        // release the old CameraX stream instead of leaking it.
        val oldCamera = camera
        val oldAnalysis = analysis
        camera = null
        preview = null
        analysis = null
        if (oldCamera != null) {
            try {
                oldCamera.cameraInfo.zoomState.removeObserver(zoomObserver)
            } catch (_: Exception) {
                // Old camera already released.
            }
        }
        try {
            oldAnalysis?.clearAnalyzer()
        } catch (_: Exception) {
            // Already cleared.
        }
        try {
            provider.unbindAll()
        } catch (e: Exception) {
            Log.w(TAG, "Camera unbindAll failed", e)
        }
        stopH264Encoder()

        val target = Protocol.RESOLUTIONS[requested.resolution] ?: Protocol.RESOLUTIONS.getValue("1080p")
        val selector = resolveSelector(provider, requested)

        // The 1440p and 4k presets ask CameraX to prefer resolution over capture rate; lower presets
        // keep the capture-rate-first default so they stay fast on modest hardware.
        val wantsHighRes = requested.resolution == "1440p" || requested.resolution == "4k"
        val resolutionSelector = ResolutionSelector.Builder()
            .setAllowedResolutionMode(
                if (wantsHighRes) {
                    ResolutionSelector.PREFER_HIGHER_RESOLUTION_OVER_CAPTURE_RATE
                } else {
                    ResolutionSelector.PREFER_CAPTURE_RATE_OVER_HIGHER_RESOLUTION
                }
            )
            .setResolutionStrategy(
                ResolutionStrategy(
                    Size(target.width, target.height),
                    ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER,
                )
            )
            .build()

        val analyzerSession = session

        // Try the requested lens first, then the default camera for that facing, then the other
        // facing (e.g. a front-camera request on a device that only has a back camera).
        val candidates = buildList {
            add(selector)
            val defaultForFacing = if (requested.facing == "user") {
                CameraSelector.DEFAULT_FRONT_CAMERA
            } else {
                CameraSelector.DEFAULT_BACK_CAMERA
            }
            if (defaultForFacing != selector) add(defaultForFacing)
            val otherFacing = if (requested.facing == "user") {
                CameraSelector.DEFAULT_BACK_CAMERA
            } else {
                CameraSelector.DEFAULT_FRONT_CAMERA
            }
            add(otherFacing)
        }
        var bound: Camera? = null
        var lastBindError: Exception? = null
        for (candidate in candidates) {
            var newPreview: Preview? = null
            var newAnalysis: ImageAnalysis? = null
            try {
                val useCases = mutableListOf<UseCase>()
                if (!jpegFallback) {
                    val previewBuilder = Preview.Builder()
                        .setResolutionSelector(resolutionSelector)
                    applyAeFpsRange(provider, candidate, previewBuilder, requested)
                    val previewUseCase = previewBuilder.build()
                    previewUseCase.setSurfaceProvider(
                        executor,
                        object : Preview.SurfaceProvider {
                            override fun onSurfaceRequested(request: SurfaceRequest) {
                                onPreviewSurfaceRequested(request, analyzerSession)
                            }
                        },
                    )
                    newPreview = previewUseCase
                    useCases.add(previewUseCase)
                } else {
                    val analysisUseCase = ImageAnalysis.Builder()
                        .setResolutionSelector(resolutionSelector)
                        .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                        .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_YUV_420_888)
                        .build()
                    analysisUseCase.setAnalyzer(executor, Analyzer(analyzerSession))
                    newAnalysis = analysisUseCase
                    useCases.add(analysisUseCase)
                }
                bound = provider.bindToLifecycle(this, candidate, *useCases.toTypedArray())
                preview = newPreview
                analysis = newAnalysis
                break
            } catch (e: Exception) {
                try {
                    newAnalysis?.clearAnalyzer()
                } catch (_: Exception) {
                    // ignore
                }
                lastBindError = e
                Log.w(TAG, "Camera bind failed for $candidate", e)
            }
        }
        if (bound == null) {
            failAndStop("Camera unavailable: ${lastBindError?.message ?: "bind failed"}")
            return
        }

        camera = bound
        try {
            bound.cameraInfo.zoomState.observe(this, zoomObserver)
        } catch (e: Exception) {
            Log.w(TAG, "Could not observe zoom state", e)
        }

        updateCapabilities()
        applyZoom(controls.zoom)
        applyTorch(controls.torch)
        applyExposure(controls.exposureCompensation)
    }

    /** Requests a fixed [60, 60] Camera2 AE target FPS range when the camera advertises it. */
    private fun applyAeFpsRange(
        provider: ProcessCameraProvider,
        selector: CameraSelector,
        builder: Preview.Builder,
        requested: CameraControls,
    ) {
        if (requested.fps < 60) return
        val info = try {
            selector.filter(provider.availableCameraInfos).firstOrNull()
        } catch (_: Throwable) {
            null
        } ?: return
        val ranges: Array<Range<Int>> = try {
            Camera2CameraInfo.from(info)
                .getCameraCharacteristic(CameraCharacteristics.CONTROL_AE_AVAILABLE_TARGET_FPS_RANGES)
        } catch (_: Throwable) {
            null
        } ?: return
        val target = 60
        if (ranges.none { it.lower == target && it.upper == target }) return
        try {
            Camera2Interop.Extender(builder)
                .setCaptureRequestOption(CaptureRequest.CONTROL_AE_TARGET_FPS_RANGE, Range(target, target))
        } catch (e: Exception) {
            Log.w(TAG, "Could not set 60fps AE target range", e)
        }
    }

    /**
     * Preview surface callback: builds the hardware H264 encoder at the surface resolution and
     * hands its input surface straight to CameraX. Falls back to JPEG ImageAnalysis if MediaCodec
     * refuses to start.
     */
    private fun onPreviewSurfaceRequested(request: SurfaceRequest, boundSession: Int) {
        if (!running || session != boundSession) {
            request.willNotProvideSurface()
            return
        }
        val executor = cameraExecutor
        val width = request.resolution.width
        val height = request.resolution.height
        if (executor == null || width <= 0 || height <= 0) {
            request.willNotProvideSurface()
            fallbackToJpeg(boundSession)
            return
        }
        val c = controls
        val created = H264Encoder.create(
            width = width,
            height = height,
            fps = c.fps,
            bitrateMbps = c.bitrateMbps,
        ) { annexB, _ -> onEncodedH264Frame(annexB, width, height) }
        if (created == null) {
            request.willNotProvideSurface()
            fallbackToJpeg(boundSession)
            return
        }
        var previous: H264Encoder? = null
        val accepted = synchronized(encoderLock) {
            if (!running || session != boundSession || jpegFallback) {
                false
            } else {
                previous = h264Encoder
                h264Encoder = created
                true
            }
        }
        previous?.stop()
        if (!accepted) {
            created.stop()
            request.willNotProvideSurface()
            return
        }
        try {
            request.provideSurface(created.inputSurface, executor) { result ->
                Log.d(TAG, "H264 preview surface released (${result.resultCode})")
            }
        } catch (e: Exception) {
            Log.w(TAG, "provideSurface failed", e)
            stopH264Encoder()
            fallbackToJpeg(boundSession)
        }
    }

    private fun fallbackToJpeg(boundSession: Int) {
        mainHandler.post {
            if (!running || session != boundSession || jpegFallback) return@post
            jpegFallback = true
            Log.w(TAG, "Hardware H.264 encoder unavailable — falling back to JPEG ImageAnalysis")
            scheduleBind()
        }
    }

    private fun stopH264Encoder() {
        val old = synchronized(encoderLock) {
            val encoder = h264Encoder
            h264Encoder = null
            encoder
        }
        try {
            old?.stop()
        } catch (e: Exception) {
            Log.w(TAG, "Stopping H.264 encoder failed", e)
        }
    }

    private fun onEncodedH264Frame(annexB: ByteArray, width: Int, height: Int) {
        if (!running) return
        val ws = client ?: return
        if (!ws.isConnected) return
        val frame = Protocol.encodeVideoH264Frame(
            timestampMs = System.currentTimeMillis().toDouble(),
            width = width,
            height = height,
            annexB = annexB,
        )
        if (ws.sendBinary(frame)) recordFrameSent(System.nanoTime())
    }

    private fun recordFrameSent(nowNs: Long) {
        framesSent += 1
        if (nowNs - lastFramesPublishNs >= 250_000_000L) {
            lastFramesPublishNs = nowNs
            val sent = framesSent
            StreamState.update { if (it.running) it.copy(framesSent = sent) else it }
        }
    }

    private fun updateCapabilities() {
        val cam = camera ?: return
        val provider = cameraProvider ?: return
        val info = cam.cameraInfo
        val zoom = info.zoomState.value
        val hasAf = try {
            val c2 = Camera2CameraInfo.from(info)
            val modes = c2.getCameraCharacteristic(CameraCharacteristics.CONTROL_AF_AVAILABLE_MODES)
            modes?.any { it != CameraCharacteristics.CONTROL_AF_MODE_OFF } == true
        } catch (_: Throwable) {
            false
        }
        val caps = CameraCapabilities(
            lenses = listLenses(provider),
            zoomMin = zoom?.minZoomRatio?.toDouble() ?: 1.0,
            zoomMax = zoom?.maxZoomRatio?.toDouble() ?: 1.0,
            torchSupported = info.hasFlashUnit(),
            exposureSupported = info.exposureState.isExposureCompensationSupported,
            focusSupported = hasAf,
            // Manual white balance / colour temperature is not applied by this client.
            whiteBalanceSupported = false,
        )
        capabilities = caps
        StreamState.update { it.copy(capabilities = caps) }
        client?.takeIf { it.isConnected }?.sendText(Protocol.capabilitiesMessage(caps))
    }

    private fun applyZoom(desired: Double) {
        val cam = camera ?: return
        val zoomState = cam.cameraInfo.zoomState.value ?: return
        val min = zoomState.minZoomRatio.toDouble()
        val max = zoomState.maxZoomRatio.toDouble()
        if (max <= min) return
        val target = desired.coerceIn(min, max).toFloat()
        if (abs(zoomState.zoomRatio - target) < 0.01f) return
        try {
            cam.cameraControl.setZoomRatio(target)
        } catch (e: Exception) {
            Log.w(TAG, "setZoomRatio failed", e)
        }
    }

    private fun applyTorch(enabled: Boolean) {
        val cam = camera ?: return
        if (enabled && !cam.cameraInfo.hasFlashUnit()) return
        try {
            cam.cameraControl.enableTorch(enabled)
        } catch (e: Exception) {
            Log.w(TAG, "enableTorch failed", e)
        }
    }

    private fun applyExposure(ev: Double) {
        val cam = camera ?: return
        val state = cam.cameraInfo.exposureState
        if (!state.isExposureCompensationSupported) return
        val step = state.exposureCompensationStep.toDouble()
        if (step <= 0.0) return
        val range = state.exposureCompensationRange
        val index = (ev / step).roundToInt().coerceIn(range.lower, range.upper)
        try {
            cam.cameraControl.setExposureCompensationIndex(index)
        } catch (e: Exception) {
            Log.w(TAG, "setExposureCompensationIndex failed", e)
        }
    }

    private fun applyAudio(c: CameraControls) {
        val streamer = audio ?: return
        val nowPermitted = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        if (nowPermitted != audioPermitted) {
            audioPermitted = nowPermitted
            StreamState.update { it.copy(audioPermitted = nowPermitted) }
        }
        val wantsAudio = c.audioEnabled && audioPermitted
        if (c.audioEnabled && !audioPermitted) {
            StreamState.update { it.copy(lastError = "Microphone permission is not granted — audio stays off.") }
        }
        if (wantsAudio && !foregroundWithMic) {
            // Android 14+ requires the microphone foreground-service type before capture starts.
            try {
                startInForeground(withMic = true)
            } catch (e: Exception) {
                Log.w(TAG, "Could not promote service to microphone type", e)
                StreamState.update {
                    it.copy(lastError = "Could not enable microphone: ${e.message ?: e.javaClass.simpleName}")
                }
                streamer.enabled = false
                return
            }
        }
        streamer.noiseSuppression = c.noiseSuppression
        streamer.enabled = wantsAudio
    }

    // ---------------------------------------------------------------------
    // Frame analysis
    // ---------------------------------------------------------------------

    private inner class Analyzer(private val analyzerSession: Int) : ImageAnalysis.Analyzer {
        private var lastSentNs = 0L

        override fun analyze(image: ImageProxy) {
            try {
                if (!running || session != analyzerSession) return
                val ws = client ?: return
                if (!ws.isConnected) return

                val c = controls
                val nowNs = System.nanoTime()
                val intervalNs = 1_000_000_000L / c.fps.coerceIn(1, 120)
                // 1/8 tolerance keeps a 30 fps camera from being decimated when 30 fps is requested.
                val thresholdNs = intervalNs - intervalNs / 8
                if (lastSentNs != 0L && nowNs - lastSentNs < thresholdNs) return
                lastSentNs = nowNs

                val frame = encoder.encode(image, c, System.currentTimeMillis().toDouble()) ?: return
                if (ws.sendBinary(frame)) recordFrameSent(nowNs)
            } catch (e: Exception) {
                Log.w(TAG, "Frame analysis error", e)
            } finally {
                image.close()
            }
        }
    }

    // ---------------------------------------------------------------------
    // Foreground notification + wake lock
    // ---------------------------------------------------------------------

    private fun createNotificationChannel() {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "slopCam streaming",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "Shown while the camera and microphone stream to LensLink"
            setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
    }

    private fun startInForeground(withMic: Boolean) {
        // Camera/microphone foreground-service types exist from Android 11 (API 30).
        // Android 8-10 keep the camera and mic running through the plain foreground service.
        val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA or
                (if (withMic) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0)
        } else {
            0
        }
        ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(), type)
        if (withMic) foregroundWithMic = true
    }

    private fun buildNotification(): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val contentIntent = PendingIntent.getActivity(this, 0, openIntent, flags)
        val stopIntent = Intent(this, CameraStreamService::class.java).setAction(ACTION_STOP)
        val stopPendingIntent = PendingIntent.getService(this, 1, stopIntent, flags)

        val snapshot = StreamState.state.value
        val text = if (snapshot.connected) {
            "Live · ${snapshot.endpoint}"
        } else {
            snapshot.statusDetail.ifBlank { "Connecting…" }
        }
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_lenslink)
            .setContentTitle("slopCam camera streaming")
            .setContentText(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setCategory(NotificationCompat.CATEGORY_SERVICE)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .setContentIntent(contentIntent)
            .addAction(0, "Stop", stopPendingIntent)
            .build()
    }

    private fun updateNotification() {
        if (!running) return
        try {
            NotificationManagerCompat.from(this).notify(NOTIFICATION_ID, buildNotification())
        } catch (_: SecurityException) {
            // POST_NOTIFICATIONS not granted: the foreground service still runs.
        }
    }

    // The partial wake lock is held only while the foreground stream is active and is
    // released in releaseResources(); a timeout would let the CPU sleep mid-stream.
    @SuppressLint("WakelockTimeout")
    private fun acquireWakeLock() {
        if (wakeLock?.isHeld == true) return
        val powerManager = getSystemService(PowerManager::class.java) ?: return
        try {
            wakeLock = powerManager.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "LensLink:stream").apply {
                setReferenceCounted(false)
                acquire()
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not acquire wake lock", e)
            wakeLock = null
        }
    }

    private fun releaseWakeLock() {
        try {
            wakeLock?.takeIf { it.isHeld }?.release()
        } catch (_: Exception) {
            // Already released.
        }
        wakeLock = null
    }
}

/**
 * Converts CameraX YUV_420_888 frames to NV21, applies sensor rotation in a single
 * pass, and compresses to JPEG. Buffers are reused between frames on the analyzer
 * thread so steady-state streaming does not churn the heap. Mirror/flip and colour
 * adjustments are applied once on the desktop hub, not here.
 */
private class Nv21FrameEncoder {
    private var bufA = ByteArray(0)
    private var bufB = ByteArray(0)
    private val jpegOut = ByteArrayOutputStream(256 * 1024)

    fun encode(image: ImageProxy, c: CameraControls, timestampMs: Double): ByteArray? {
        val srcW = image.width
        val srcH = image.height
        if (srcW < 2 || srcH < 2 || (srcW and 1) != 0 || (srcH and 1) != 0) return null
        val frameBytes = srcW * srcH * 3 / 2
        if (bufA.size < frameBytes) {
            bufA = ByteArray(frameBytes)
            bufB = ByteArray(frameBytes)
        }

        val src = bufA
        copyPlanesToNv21(image, src)

        val rotationDegrees = image.imageInfo.rotationDegrees + c.rotation
        val rotation = (((rotationDegrees % 360) + 360) % 360 / 90) * 90
        val needsTransform = rotation != 0
        val outW: Int
        val outH: Int
        val pixels: ByteArray
        if (!needsTransform) {
            outW = srcW
            outH = srcH
            pixels = src
        } else {
            outW = if (rotation == 90 || rotation == 270) srcH else srcW
            outH = if (rotation == 90 || rotation == 270) srcW else srcH
            val dest = bufB
            transform(src, dest, srcW, srcH, outW, outH, rotation)
            // Swap so the next frame fills the other buffer.
            bufA = dest
            bufB = src
            pixels = dest
        }

        jpegOut.reset()
        val yuv = YuvImage(pixels, ImageFormat.NV21, outW, outH, null)
        val quality = (c.quality.coerceIn(0.3, 0.98) * 100.0).roundToInt().coerceIn(30, 98)
        if (!yuv.compressToJpeg(Rect(0, 0, outW, outH), quality, jpegOut)) return null
        return Protocol.encodeVideoJpegFrame(
            timestampMs = timestampMs,
            width = outW,
            height = outH,
            jpeg = jpegOut.toByteArray(),
        )
    }

    private fun copyPlanesToNv21(image: ImageProxy, dst: ByteArray) {
        val w = image.width
        val h = image.height
        val planes = image.planes
        val yPlane = planes[0]
        val uPlane = planes[1]
        val vPlane = planes[2]
        val yBuf = yPlane.buffer
        val uBuf = uPlane.buffer
        val vBuf = vPlane.buffer
        // Absolute get() indexes from buffer index 0, so offset by each plane's initial position.
        val yBase = yBuf.position()
        val uBase = uBuf.position()
        val vBase = vBuf.position()

        // Y plane (full resolution).
        var pos = 0
        val yRowStride = yPlane.rowStride
        val yPixelStride = yPlane.pixelStride
        if (yPixelStride == 1) {
            for (row in 0 until h) {
                yBuf.position(yBase + row * yRowStride)
                yBuf.get(dst, pos, w)
                pos += w
            }
        } else {
            for (row in 0 until h) {
                val rowStart = yBase + row * yRowStride
                for (col in 0 until w) {
                    dst[pos++] = yBuf.get(rowStart + col * yPixelStride)
                }
            }
        }

        // Interleaved VU plane: NV21 requires V before U.
        val uRowStride = uPlane.rowStride
        val uPixelStride = uPlane.pixelStride
        val vRowStride = vPlane.rowStride
        val vPixelStride = vPlane.pixelStride
        val uvW = w / 2
        val uvH = h / 2
        var uvPos = w * h
        for (row in 0 until uvH) {
            val uRow = uBase + row * uRowStride
            val vRow = vBase + row * vRowStride
            for (col in 0 until uvW) {
                dst[uvPos++] = vBuf.get(vRow + col * vPixelStride)
                dst[uvPos++] = uBuf.get(uRow + col * uPixelStride)
            }
        }
    }

    /**
     * Single-pass rotation transform. Destination coordinates map back to source
     * coordinates via the affine coefficients `sx = a*dx + b*dy + c`, `sy = d*dx + e*dy + f`,
     * where rotation is clockwise in 90-degree steps.
     */
    private fun transform(
        src: ByteArray,
        dst: ByteArray,
        srcW: Int,
        srcH: Int,
        outW: Int,
        outH: Int,
        rotation: Int,
    ) {
        val yCoef = coefficients(srcW, srcH, rotation)
        val yA = yCoef[0]
        val yB = yCoef[1]
        val yC = yCoef[2]
        val yD = yCoef[3]
        val yE = yCoef[4]
        val yF = yCoef[5]
        for (dy in 0 until outH) {
            var sx = yB * dy + yC
            var sy = yE * dy + yF
            val rowOut = dy * outW
            for (dx in 0 until outW) {
                dst[rowOut + dx] = src[sy * srcW + sx]
                sx += yA
                sy += yD
            }
        }

        val uvSrcW = srcW / 2
        val uvSrcH = srcH / 2
        val uvOutW = outW / 2
        val uvOutH = outH / 2
        val uvCoef = coefficients(uvSrcW, uvSrcH, rotation)
        val cA = uvCoef[0]
        val cB = uvCoef[1]
        val cC = uvCoef[2]
        val cD = uvCoef[3]
        val cE = uvCoef[4]
        val cF = uvCoef[5]
        val srcUvBase = srcW * srcH
        val dstUvBase = outW * outH
        for (dy in 0 until uvOutH) {
            var sx = cB * dy + cC
            var sy = cE * dy + cF
            var outIdx = dstUvBase + dy * uvOutW * 2
            for (dx in 0 until uvOutW) {
                val srcIdx = srcUvBase + (sy * uvSrcW + sx) * 2
                dst[outIdx] = src[srcIdx]
                dst[outIdx + 1] = src[srcIdx + 1]
                outIdx += 2
                sx += cA
                sy += cD
            }
        }
    }

    /** Returns `[a, b, c, d, e, f]` mapping destination coordinates to source coordinates. */
    private fun coefficients(
        srcW: Int,
        srcH: Int,
        rotation: Int,
    ): IntArray {
        var a: Int
        var b: Int
        var c: Int
        var d: Int
        var e: Int
        var f: Int
        when (rotation) {
            90 -> {
                a = 0; b = 1; c = 0
                d = -1; e = 0; f = srcH - 1
            }
            180 -> {
                a = -1; b = 0; c = srcW - 1
                d = 0; e = -1; f = srcH - 1
            }
            270 -> {
                a = 0; b = -1; c = srcW - 1
                d = 1; e = 0; f = 0
            }
            else -> {
                a = 1; b = 0; c = 0
                d = 0; e = 1; f = 0
            }
        }
        return intArrayOf(a, b, c, d, e, f)
    }
}
