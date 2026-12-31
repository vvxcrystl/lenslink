package com.lenslink.cam

import org.json.JSONArray
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * LensLink wire contract. This mirrors `shared/protocol.ts` byte for byte:
 *
 * Binary WebSocket frames:
 *   byte 0      FrameType (0x01 JPEG video, 0x02 PCM16LE audio, 0x03 H.264 Annex-B)
 *   bytes 1..8  Float64 big-endian timestamp (ms since epoch)
 *   bytes 9..10 Uint16 big-endian width (video) or sampleRate / 100 (audio)
 *   bytes 11..12 Uint16 big-endian height (video) or channels (audio)
 *   bytes 13..  payload
 *
 * JSON messages: hello, welcome, state, telemetry, controls:update, source:select,
 * capabilities, keyframe:request, ping, pong, error.
 */
object Protocol {
    const val BINARY_HEADER_BYTES = 13

    const val FRAME_TYPE_VIDEO_JPEG = 0x01
    const val FRAME_TYPE_AUDIO_PCM16 = 0x02
    const val FRAME_TYPE_VIDEO_H264 = 0x03

    const val ROLE_CAMERA = "camera"
    const val KIND_ANDROID_NATIVE = "android-native"

    const val MSG_KEYFRAME_REQUEST = "keyframe:request"

    const val DEFAULT_BITRATE_MBPS = 16
    const val MIN_BITRATE_MBPS = 2
    const val MAX_BITRATE_MBPS = 50

    const val AUDIO_SAMPLE_RATE = 48_000
    const val AUDIO_CHANNELS = 1

    /** Default hub endpoint when the phone is connected over USB with `adb reverse tcp:4748 tcp:4748`. */
    const val DEFAULT_WS_URL = "ws://127.0.0.1:4748/ws"

    data class Resolution(val width: Int, val height: Int)

    val RESOLUTIONS: Map<String, Resolution> = linkedMapOf(
        "480p" to Resolution(854, 480),
        "720p" to Resolution(1280, 720),
        "1080p" to Resolution(1920, 1080),
        "1440p" to Resolution(2560, 1440),
        "4k" to Resolution(3840, 2160),
    )

    val RESOLUTION_PRESETS: List<String> = RESOLUTIONS.keys.toList()
    val FPS_PRESETS: List<Int> = listOf(15, 24, 30, 60)

    // ---------------------------------------------------------------------
    // Binary framing
    // ---------------------------------------------------------------------

    /**
     * Encodes one binary frame. Layout is identical to `encodeBinaryFrame` in
     * `shared/protocol.ts`: 13-byte big-endian header followed by [length] payload bytes.
     */
    fun encodeFrame(
        type: Int,
        timestampMs: Double,
        metaA: Int,
        metaB: Int,
        payload: ByteArray,
        offset: Int = 0,
        length: Int = payload.size - offset,
    ): ByteArray {
        require(offset >= 0 && length >= 0 && offset + length <= payload.size) {
            "payload slice out of bounds"
        }
        val frame = ByteArray(BINARY_HEADER_BYTES + length)
        ByteBuffer.wrap(frame).order(ByteOrder.BIG_ENDIAN).apply {
            put(0, type.toByte())
            putDouble(1, timestampMs)
            putShort(9, (metaA and 0xFFFF).toShort())
            putShort(11, (metaB and 0xFFFF).toShort())
        }
        System.arraycopy(payload, offset, frame, BINARY_HEADER_BYTES, length)
        return frame
    }

    /** JPEG video frame: type 0x01, metaA = width, metaB = height. */
    fun encodeVideoJpegFrame(
        timestampMs: Double,
        width: Int,
        height: Int,
        jpeg: ByteArray,
        offset: Int = 0,
        length: Int = jpeg.size - offset,
    ): ByteArray = encodeFrame(
        type = FRAME_TYPE_VIDEO_JPEG,
        timestampMs = timestampMs,
        metaA = width and 0xFFFF,
        metaB = height and 0xFFFF,
        payload = jpeg,
        offset = offset,
        length = length,
    )

    /** PCM16LE audio frame: type 0x02, metaA = sampleRate / 100, metaB = channels. */
    fun encodeAudioPcm16Frame(
        timestampMs: Double,
        sampleRate: Int,
        channels: Int,
        pcm: ByteArray,
        offset: Int = 0,
        length: Int = pcm.size - offset,
    ): ByteArray = encodeFrame(
        type = FRAME_TYPE_AUDIO_PCM16,
        timestampMs = timestampMs,
        metaA = (sampleRate / 100).coerceIn(0, 0xFFFF),
        metaB = channels.coerceIn(0, 0xFFFF),
        payload = pcm,
        offset = offset,
        length = length,
    )

    /** H.264 Annex-B video frame: type 0x03, metaA = width, metaB = height. */
    fun encodeVideoH264Frame(
        timestampMs: Double,
        width: Int,
        height: Int,
        annexB: ByteArray,
        offset: Int = 0,
        length: Int = annexB.size - offset,
    ): ByteArray = encodeFrame(
        type = FRAME_TYPE_VIDEO_H264,
        timestampMs = timestampMs,
        metaA = width and 0xFFFF,
        metaB = height and 0xFFFF,
        payload = annexB,
        offset = offset,
        length = length,
    )

    data class FrameHeader(
        val type: Int,
        val timestampMs: Double,
        val metaA: Int,
        val metaB: Int,
    )

    /** Decodes the 13-byte header. Returns null for short buffers or unknown frame types. */
    fun decodeHeader(bytes: ByteArray, offset: Int = 0): FrameHeader? {
        if (offset < 0 || bytes.size - offset < BINARY_HEADER_BYTES) return null
        val buf = ByteBuffer.wrap(bytes, offset, BINARY_HEADER_BYTES)
            .slice()
            .order(ByteOrder.BIG_ENDIAN)
        val type = buf.get(0).toInt() and 0xFF
        if (type != FRAME_TYPE_VIDEO_JPEG && type != FRAME_TYPE_AUDIO_PCM16 && type != FRAME_TYPE_VIDEO_H264) {
            return null
        }
        return FrameHeader(
            type = type,
            timestampMs = buf.getDouble(1),
            metaA = buf.getShort(9).toInt() and 0xFFFF,
            metaB = buf.getShort(11).toInt() and 0xFFFF,
        )
    }

    // ---------------------------------------------------------------------
    // JSON message helpers
    // ---------------------------------------------------------------------

    fun helloMessage(
        pin: String?,
        capabilities: CameraCapabilities?,
        name: String = "LensLink Android",
    ): String {
        val json = JSONObject()
            .put("type", "hello")
            .put("role", ROLE_CAMERA)
            .put("name", name)
            .put("kind", KIND_ANDROID_NATIVE)
        if (!pin.isNullOrBlank()) json.put("pin", pin)
        if (capabilities != null) json.put("capabilities", capabilities.toJson())
        return json.toString()
    }

    fun capabilitiesMessage(capabilities: CameraCapabilities): String =
        JSONObject()
            .put("type", "capabilities")
            .put("capabilities", capabilities.toJson())
            .toString()

    fun controlsUpdateMessage(patch: JSONObject): String =
        JSONObject()
            .put("type", "controls:update")
            .put("patch", patch)
            .toString()

    fun pongMessage(ts: Long): String =
        JSONObject()
            .put("type", "pong")
            .put("ts", ts)
            .toString()

    /** True when [text] is a JSON `keyframe:request` message from the hub. */
    fun isKeyframeRequest(text: String): Boolean {
        val type = try {
            JSONObject(text).optString("type")
        } catch (_: Exception) {
            return false
        }
        return type == MSG_KEYFRAME_REQUEST
    }

    /** Builds a JSON patch; `null` values become JSON null so fields like `deviceId` can be cleared. */
    fun patch(vararg pairs: Pair<String, Any?>): JSONObject {
        val obj = JSONObject()
        for ((key, value) in pairs) obj.put(key, value ?: JSONObject.NULL)
        return obj
    }
}

// -------------------------------------------------------------------------
// Contract models (CameraControls, CameraCapabilities)
// -------------------------------------------------------------------------

data class LensInfo(
    val deviceId: String,
    val label: String,
    val facing: String,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("deviceId", deviceId)
        .put("label", label)
        .put("facing", facing)
}

data class CameraCapabilities(
    val lenses: List<LensInfo> = emptyList(),
    val zoomMin: Double = 1.0,
    val zoomMax: Double = 1.0,
    val torchSupported: Boolean = false,
    val exposureSupported: Boolean = false,
    val focusSupported: Boolean = false,
    val whiteBalanceSupported: Boolean = false,
) {
    fun toJson(): JSONObject {
        val lensArray = JSONArray()
        lenses.forEach { lensArray.put(it.toJson()) }
        return JSONObject()
            .put("lenses", lensArray)
            .put("zoomMin", zoomMin)
            .put("zoomMax", zoomMax)
            .put("torchSupported", torchSupported)
            .put("exposureSupported", exposureSupported)
            .put("focusSupported", focusSupported)
            .put("whiteBalanceSupported", whiteBalanceSupported)
    }
}

/** Mirrors `CameraControls` / `DEFAULT_CAMERA_CONTROLS` from `shared/protocol.ts`. */
data class CameraControls(
    val resolution: String = "1080p",
    val fps: Int = 60,
    val bitrateMbps: Int = Protocol.DEFAULT_BITRATE_MBPS,
    val quality: Double = 0.85,
    val facing: String = "environment",
    val deviceId: String? = null,
    val zoom: Double = 1.0,
    val exposureCompensation: Double = 0.0,
    val focusMode: String = "continuous",
    val focusDistance: Double = 0.5,
    val whiteBalanceMode: String = "auto",
    val colorTemperature: Double = 5200.0,
    val torch: Boolean = false,
    val mirrorX: Boolean = false,
    val flipY: Boolean = false,
    val rotation: Int = 0,
    val brightness: Double = 0.0,
    val contrast: Double = 1.0,
    val saturation: Double = 1.0,
    val sharpness: Double = 0.2,
    val lowLightBoost: Boolean = false,
    val blackoutScreen: Boolean = false,
    val gridOverlay: Boolean = false,
    val audioEnabled: Boolean = true,
    val audioGain: Double = 1.0,
    val audioMuted: Boolean = false,
    val noiseSuppression: Boolean = true,
) {
    /**
     * Applies a partial `controls:update` patch on top of these controls.
     * Unknown keys are ignored, numbers are clamped to the contract ranges and
     * `deviceId: null` clears the pinned lens.
     */
    fun withPatch(patch: JSONObject): CameraControls {
        val resolution = if (patch.has("resolution") && !patch.isNull("resolution")) {
            patch.optString("resolution").takeIf { it in Protocol.RESOLUTIONS } ?: this.resolution
        } else {
            this.resolution
        }
        val facing = patch.stringIn("facing", this.facing, setOf("environment", "user"))
        val deviceId = if (patch.has("deviceId")) {
            if (patch.isNull("deviceId")) null else patch.optString("deviceId").takeIf { it.isNotBlank() }
        } else {
            this.deviceId
        }
        val rotationRaw = (((patch.intOr("rotation", this.rotation) % 360) + 360) % 360 / 90) * 90
        return CameraControls(
            resolution = resolution,
            fps = patch.intOr("fps", this.fps).coerceIn(1, 120),
            bitrateMbps = patch.intOr("bitrateMbps", this.bitrateMbps)
                .coerceIn(Protocol.MIN_BITRATE_MBPS, Protocol.MAX_BITRATE_MBPS),
            quality = patch.doubleOr("quality", this.quality).coerceIn(0.3, 0.98),
            facing = facing,
            deviceId = deviceId,
            zoom = patch.doubleOr("zoom", this.zoom).coerceIn(1.0, 10.0),
            exposureCompensation = patch.doubleOr("exposureCompensation", this.exposureCompensation).coerceIn(-2.0, 2.0),
            focusMode = patch.stringIn("focusMode", this.focusMode, setOf("continuous", "manual")),
            focusDistance = patch.doubleOr("focusDistance", this.focusDistance).coerceIn(0.0, 1.0),
            whiteBalanceMode = patch.stringIn("whiteBalanceMode", this.whiteBalanceMode, setOf("auto", "manual")),
            colorTemperature = patch.doubleOr("colorTemperature", this.colorTemperature).coerceIn(2800.0, 7500.0),
            torch = patch.boolOr("torch", this.torch),
            mirrorX = patch.boolOr("mirrorX", this.mirrorX),
            flipY = patch.boolOr("flipY", this.flipY),
            rotation = rotationRaw,
            brightness = patch.doubleOr("brightness", this.brightness).coerceIn(-1.0, 1.0),
            contrast = patch.doubleOr("contrast", this.contrast).coerceIn(0.5, 2.0),
            saturation = patch.doubleOr("saturation", this.saturation).coerceIn(0.0, 2.0),
            sharpness = patch.doubleOr("sharpness", this.sharpness).coerceIn(0.0, 2.0),
            lowLightBoost = patch.boolOr("lowLightBoost", this.lowLightBoost),
            blackoutScreen = patch.boolOr("blackoutScreen", this.blackoutScreen),
            gridOverlay = patch.boolOr("gridOverlay", this.gridOverlay),
            audioEnabled = patch.boolOr("audioEnabled", this.audioEnabled),
            audioGain = patch.doubleOr("audioGain", this.audioGain).coerceIn(0.0, 2.0),
            audioMuted = patch.boolOr("audioMuted", this.audioMuted),
            noiseSuppression = patch.boolOr("noiseSuppression", this.noiseSuppression),
        )
    }

    fun toJson(): JSONObject {
        val json = JSONObject()
            .put("resolution", resolution)
            .put("fps", fps)
            .put("bitrateMbps", bitrateMbps)
            .put("quality", quality)
            .put("facing", facing)
            .put("zoom", zoom)
            .put("exposureCompensation", exposureCompensation)
            .put("focusMode", focusMode)
            .put("focusDistance", focusDistance)
            .put("whiteBalanceMode", whiteBalanceMode)
            .put("colorTemperature", colorTemperature)
            .put("torch", torch)
            .put("mirrorX", mirrorX)
            .put("flipY", flipY)
            .put("rotation", rotation)
            .put("brightness", brightness)
            .put("contrast", contrast)
            .put("saturation", saturation)
            .put("sharpness", sharpness)
            .put("lowLightBoost", lowLightBoost)
            .put("blackoutScreen", blackoutScreen)
            .put("gridOverlay", gridOverlay)
            .put("audioEnabled", audioEnabled)
            .put("audioGain", audioGain)
            .put("audioMuted", audioMuted)
            .put("noiseSuppression", noiseSuppression)
        if (deviceId != null) json.put("deviceId", deviceId)
        return json
    }

    companion object {
        /** Parses a full controls object (e.g. `state.controls` in `welcome`/`state`). */
        fun fromJson(json: JSONObject, base: CameraControls = CameraControls()): CameraControls = base.withPatch(json)
    }
}

private fun JSONObject.doubleOr(key: String, fallback: Double): Double =
    if (has(key) && !isNull(key)) {
        optDouble(key, fallback).let { if (it.isNaN()) fallback else it }
    } else {
        fallback
    }

private fun JSONObject.intOr(key: String, fallback: Int): Int =
    if (has(key) && !isNull(key)) optInt(key, fallback) else fallback

private fun JSONObject.boolOr(key: String, fallback: Boolean): Boolean =
    if (has(key) && !isNull(key)) optBoolean(key, fallback) else fallback

private fun JSONObject.stringIn(key: String, fallback: String, allowed: Set<String>): String =
    if (has(key) && !isNull(key)) optString(key).takeIf { it in allowed } ?: fallback else fallback
