package com.lenslink.cam

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.os.Build
import android.os.Bundle
import android.util.Log
import android.view.Surface

/**
 * Hardware H.264 encoder fed directly by a zero-copy GPU [inputSurface] (CameraX Preview).
 *
 * - H.264 High profile when the device encoder accepts it, falling back to Main then the
 *   codec default.
 * - 2 second GOP, realtime priority and low latency where the platform supports it.
 * - Output is Annex-B; the cached SPS+PPS (`BUFFER_FLAG_CODEC_CONFIG`) is prepended to
 *   every IDR (`BUFFER_FLAG_KEY_FRAME`) so each keyframe is self-contained.
 */
class H264Encoder private constructor(
    private val codec: MediaCodec,
    private val surface: Surface,
    private val onFrame: (annexB: ByteArray, isKeyFrame: Boolean) -> Unit,
) {
    private val lock = Any()

    @Volatile
    private var running = false
    @Volatile
    private var codecConfig: ByteArray? = null
    private var drainThread: Thread? = null

    val inputSurface: Surface
        get() = surface

    /** Asks the encoder for an immediate IDR frame (no-op if the codec has stopped). */
    fun requestKeyFrame() {
        if (!running) return
        synchronized(lock) {
            if (!running) return
            try {
                val params = Bundle()
                params.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0)
                codec.setParameters(params)
            } catch (e: Exception) {
                Log.w(TAG, "requestKeyFrame failed", e)
            }
        }
    }

    /** Updates the target bitrate on the fly without restarting the encoder. */
    fun setBitrate(bitrateMbps: Int) {
        val bps = clampBitrateMbps(bitrateMbps) * 1_000_000
        if (!running) return
        synchronized(lock) {
            if (!running) return
            try {
                val params = Bundle()
                params.putInt(MediaCodec.PARAMETER_KEY_VIDEO_BITRATE, bps)
                codec.setParameters(params)
            } catch (e: Exception) {
                Log.w(TAG, "setBitrate failed", e)
            }
        }
    }

    /** Stops the drain thread and releases the codec and input surface. Safe to call repeatedly. */
    fun stop() {
        if (!running) {
            try {
                surface.release()
            } catch (_: Exception) {
                // Already released.
            }
            return
        }
        running = false
        synchronized(lock) {
            try {
                codec.stop()
            } catch (_: Exception) {
                // Codec already stopped or in an error state.
            }
        }
        try {
            drainThread?.join(500)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        drainThread = null
        synchronized(lock) {
            try {
                codec.release()
            } catch (_: Exception) {
                // Already released.
            }
        }
        try {
            surface.release()
        } catch (_: Exception) {
            // Already released.
        }
    }

    private fun startDrainThread() {
        running = true
        drainThread = Thread({ drainLoop() }, "lenslink-h264-encoder").apply {
            isDaemon = true
            start()
        }
    }

    private fun drainLoop() {
        val info = MediaCodec.BufferInfo()
        while (running) {
            val index = try {
                codec.dequeueOutputBuffer(info, 10_000L)
            } catch (e: Exception) {
                if (running) Log.w(TAG, "dequeueOutputBuffer failed", e)
                break
            }
            when {
                index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                    try {
                        captureCsdFromFormat(codec.outputFormat)
                    } catch (_: Exception) {
                        // csd-0/csd-1 may be absent; the codec-config buffer is used instead.
                    }
                }
                index == MediaCodec.INFO_TRY_AGAIN_LATER || index == MediaCodec.INFO_OUTPUT_BUFFERS_CHANGED -> Unit
                index >= 0 -> {
                    try {
                        val out = codec.getOutputBuffer(index)
                        if (out != null && info.size > 0) {
                            out.position(info.offset)
                            out.limit(info.offset + info.size)
                            val data = ByteArray(info.size)
                            out.get(data)
                            val isConfig = (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
                            if (isConfig) {
                                codecConfig = data
                            } else {
                                val isKey = (info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0
                                val config = codecConfig
                                val payload = if (isKey && config != null && config.isNotEmpty() && !startsWith(data, config)) {
                                    ByteArray(config.size + data.size).also { combined ->
                                        System.arraycopy(config, 0, combined, 0, config.size)
                                        System.arraycopy(data, 0, combined, config.size, data.size)
                                    }
                                } else {
                                    data
                                }
                                if (running) {
                                    try {
                                        onFrame(payload, isKey)
                                    } catch (e: Exception) {
                                        Log.w(TAG, "onFrame callback failed", e)
                                    }
                                }
                            }
                        }
                    } catch (e: Exception) {
                        if (running) Log.w(TAG, "Error reading encoder output", e)
                    } finally {
                        try {
                            codec.releaseOutputBuffer(index, false)
                        } catch (_: Exception) {
                            // Codec stopped concurrently.
                        }
                    }
                }
            }
        }
    }

    private fun captureCsdFromFormat(format: MediaFormat) {
        if (codecConfig != null) return
        val parts = mutableListOf<ByteArray>()
        for (key in arrayOf("csd-0", "csd-1")) {
            val buffer = try {
                format.getByteBuffer(key)
            } catch (_: Exception) {
                null
            } ?: continue
            val dup = buffer.duplicate()
            val bytes = ByteArray(dup.remaining())
            dup.get(bytes)
            if (bytes.isNotEmpty()) parts.add(bytes)
        }
        if (parts.isEmpty()) return
        val total = parts.sumOf { it.size }
        val combined = ByteArray(total)
        var offset = 0
        for (part in parts) {
            System.arraycopy(part, 0, combined, offset, part.size)
            offset += part.size
        }
        codecConfig = combined
    }

    private fun startsWith(data: ByteArray, prefix: ByteArray): Boolean {
        if (data.size < prefix.size) return false
        for (i in prefix.indices) {
            if (data[i] != prefix[i]) return false
        }
        return true
    }

    companion object {
        private const val TAG = "LensLinkH264"
        const val DEFAULT_FPS = 60
        const val GOP_SECONDS = 2

        fun clampBitrateMbps(bitrateMbps: Int): Int =
            bitrateMbps.coerceIn(Protocol.MIN_BITRATE_MBPS, Protocol.MAX_BITRATE_MBPS)

        /**
         * Creates, configures and starts a hardware H.264 surface-input encoder.
         * Returns null if no usable encoder can be configured (caller should fall back to JPEG).
         */
        fun create(
            width: Int,
            height: Int,
            fps: Int = DEFAULT_FPS,
            bitrateMbps: Int = Protocol.DEFAULT_BITRATE_MBPS,
            onFrame: (annexB: ByteArray, isKeyFrame: Boolean) -> Unit,
        ): H264Encoder? {
            if (width <= 0 || height <= 0) return null
            val frameRate = fps.coerceIn(1, 120)
            val clampedMbps = clampBitrateMbps(bitrateMbps)
            val profiles = listOf(
                MediaCodecInfo.CodecProfileLevel.AVCProfileHigh,
                MediaCodecInfo.CodecProfileLevel.AVCProfileMain,
                null,
            )
            var created: H264Encoder? = null
            var lastError: Throwable? = null
            for (profile in profiles) {
                var candidate: MediaCodec? = null
                var inputSurface: Surface? = null
                try {
                    candidate = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
                    val format = buildFormat(candidate, width, height, frameRate, clampedMbps, profile)
                    candidate.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                    inputSurface = candidate.createInputSurface()
                    candidate.start()
                    created = H264Encoder(candidate, inputSurface, onFrame)
                    Log.i(
                        TAG,
                        "H.264 encoder started ${width}x${height}@${frameRate} ${clampedMbps}Mbps profile=${profile ?: "default"}",
                    )
                    break
                } catch (t: Throwable) {
                    lastError = t
                    try {
                        inputSurface?.release()
                    } catch (_: Exception) {
                        // ignore
                    }
                    try {
                        candidate?.release()
                    } catch (_: Exception) {
                        // ignore
                    }
                }
            }
            val encoder = created
            if (encoder == null) {
                Log.w(TAG, "Hardware H.264 encoder unavailable", lastError)
                return null
            }
            encoder.startDrainThread()
            return encoder
        }

        private fun buildFormat(
            codec: MediaCodec,
            width: Int,
            height: Int,
            fps: Int,
            bitrateMbps: Int,
            profile: Int?,
        ): MediaFormat {
            val format = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, width, height)
            format.setInteger(
                MediaFormat.KEY_COLOR_FORMAT,
                MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface,
            )
            format.setInteger(MediaFormat.KEY_BIT_RATE, bitrateMbps * 1_000_000)
            format.setInteger(MediaFormat.KEY_FRAME_RATE, fps)
            format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, GOP_SECONDS)
            if (profile != null) format.setInteger(MediaFormat.KEY_PROFILE, profile)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
                format.setInteger(MediaFormat.KEY_PRIORITY, 0)
                format.setInteger(MediaFormat.KEY_OPERATING_RATE, fps)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                format.setInteger(MediaFormat.KEY_LATENCY, 0)
            }
            try {
                val capabilities = codec.codecInfo.getCapabilitiesForType(MediaFormat.MIMETYPE_VIDEO_AVC)
                val encoderCaps = capabilities.encoderCapabilities
                if (encoderCaps != null) {
                    val mode = when {
                        encoderCaps.isBitrateModeSupported(MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR) ->
                            MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR
                        encoderCaps.isBitrateModeSupported(MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR) ->
                            MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR
                        else -> null
                    }
                    if (mode != null) format.setInteger(MediaFormat.KEY_BITRATE_MODE, mode)
                }
            } catch (_: Exception) {
                // Leave the codec's preferred bitrate mode.
            }
            return format
        }
    }
}
