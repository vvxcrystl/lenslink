package com.lenslink.cam

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import android.media.audiofx.NoiseSuppressor
import android.os.SystemClock
import androidx.core.content.ContextCompat
import kotlin.math.roundToInt
import kotlin.math.sqrt

/**
 * Captures 48 kHz mono PCM16LE from the microphone and emits LensLink binary
 * audio frames (type 0x02, metaA = sampleRate / 100 = 480, metaB = channels = 1).
 *
 * Audio is read in 20 ms chunks (960 samples / 1920 bytes). [gain] and [muted]
 * are applied in place to the little-endian samples before framing, and the
 * per-chunk RMS level (0..1) is reported through [onLevel].
 *
 * All AudioRecord ownership stays on the worker thread; callers only flip the
 * volatile properties from any thread.
 */
class AudioStreamer(
    private val context: Context,
    private val onFrame: (ByteArray) -> Unit,
    private val onLevel: (Float) -> Unit = {},
    private val onError: (String) -> Unit = {},
) {
    @Volatile
    var enabled: Boolean = false
        set(value) {
            field = value
            wake()
        }

    @Volatile
    var gain: Double = 1.0
        set(value) {
            field = value.coerceIn(0.0, 2.0)
        }

    @Volatile
    var muted: Boolean = false

    @Volatile
    var noiseSuppression: Boolean = true
        set(value) {
            if (field != value) {
                field = value
                wake()
            }
        }

    private val lock = Object()
    private var running = false
    private var worker: Thread? = null

    // Owned by the worker thread.
    private var noiseSuppressor: NoiseSuppressor? = null
    private var lastReportedError: String? = null

    private fun wake() {
        synchronized(lock) { lock.notifyAll() }
    }

    /** Starts the capture worker thread. Safe to call more than once. */
    fun start() {
        synchronized(lock) {
            if (running) return
            running = true
        }
        worker = Thread({ loop() }, "lenslink-audio").apply {
            isDaemon = true
            start()
        }
    }

    /** Stops capture and waits briefly for the worker thread to release the microphone. */
    fun stop() {
        val thread: Thread?
        synchronized(lock) {
            running = false
            enabled = false
            lock.notifyAll()
            thread = worker
            worker = null
        }
        try {
            thread?.join(1_500)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }

    private fun hasMicPermission(): Boolean =
        ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED

    private fun loop() {
        var record: AudioRecord? = null
        var activeConfig = -1
        val chunk = ByteArray(CHUNK_BYTES)
        var lastLevelAt = 0L
        try {
            while (true) {
                val shouldRun: Boolean
                val wantEnabled: Boolean
                val wantConfig: Int
                synchronized(lock) {
                    shouldRun = running
                    wantEnabled = enabled
                    wantConfig = if (noiseSuppression) 1 else 0
                }
                if (!shouldRun) break

                if (!wantEnabled || !hasMicPermission()) {
                    if (record != null) {
                        releaseRecord(record)
                        record = null
                        activeConfig = -1
                        emitLevel(0f)
                    }
                    synchronized(lock) {
                        if (running && (!enabled || !hasMicPermission())) lock.wait(150)
                    }
                    continue
                }

                if (record == null || activeConfig != wantConfig) {
                    releaseRecord(record)
                    record = null
                    activeConfig = -1
                    val opened = openRecord(enableNoiseSuppression = wantConfig == 1)
                    if (opened == null) {
                        synchronized(lock) { if (running) lock.wait(1_000) }
                        continue
                    }
                    record = opened
                    activeConfig = wantConfig
                }

                val bytesRead = try {
                    record.read(chunk, 0, chunk.size)
                } catch (_: Exception) {
                    -2
                }
                if (bytesRead < 0) {
                    reportError("Microphone read failed (code $bytesRead)")
                    releaseRecord(record)
                    record = null
                    activeConfig = -1
                    synchronized(lock) { if (running) lock.wait(250) }
                    continue
                }
                if (bytesRead < 2) continue

                val usable = bytesRead and 1.inv() // whole 16-bit samples only
                val gainNow = if (muted) 0.0 else gain
                var sumSquares = 0.0
                var i = 0
                while (i < usable) {
                    val raw = ((chunk[i + 1].toInt() shl 8) or (chunk[i].toInt() and 0xFF)).toShort().toInt()
                    val scaled = (raw * gainNow).roundToInt().coerceIn(-32768, 32767)
                    chunk[i] = (scaled and 0xFF).toByte()
                    chunk[i + 1] = ((scaled shr 8) and 0xFF).toByte()
                    sumSquares += scaled.toDouble() * scaled.toDouble()
                    i += 2
                }

                val frame = Protocol.encodeAudioPcm16Frame(
                    timestampMs = System.currentTimeMillis().toDouble(),
                    sampleRate = Protocol.AUDIO_SAMPLE_RATE,
                    channels = Protocol.AUDIO_CHANNELS,
                    pcm = chunk,
                    offset = 0,
                    length = usable,
                )
                try {
                    onFrame(frame)
                } catch (_: Exception) {
                    // A dropped frame must never stop audio capture.
                }

                val now = SystemClock.elapsedRealtime()
                if (now - lastLevelAt >= LEVEL_INTERVAL_MS) {
                    lastLevelAt = now
                    val samples = usable / 2
                    val rms = if (samples > 0) {
                        (sqrt(sumSquares / samples) / 32768.0).toFloat().coerceIn(0f, 1f)
                    } else {
                        0f
                    }
                    emitLevel(rms)
                }
            }
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } catch (e: Exception) {
            reportError("Audio capture stopped: ${e.message ?: e.javaClass.simpleName}")
        } finally {
            releaseRecord(record)
            emitLevel(0f)
        }
    }

    @SuppressLint("MissingPermission")
    private fun openRecord(enableNoiseSuppression: Boolean): AudioRecord? {
        if (!hasMicPermission()) return null
        val minBuffer = AudioRecord.getMinBufferSize(
            Protocol.AUDIO_SAMPLE_RATE,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuffer <= 0) {
            reportError("This device does not support 48 kHz mono PCM16 capture")
            return null
        }
        val record = try {
            AudioRecord(
                MediaRecorder.AudioSource.MIC,
                Protocol.AUDIO_SAMPLE_RATE,
                AudioFormat.CHANNEL_IN_MONO,
                AudioFormat.ENCODING_PCM_16BIT,
                maxOf(minBuffer, CHUNK_BYTES * 4),
            )
        } catch (e: Exception) {
            reportError("Could not open microphone: ${e.message ?: e.javaClass.simpleName}")
            return null
        }
        if (record.state != AudioRecord.STATE_INITIALIZED) {
            record.release()
            reportError("Microphone could not be initialized")
            return null
        }
        try {
            record.startRecording()
        } catch (e: Exception) {
            record.release()
            reportError("Could not start microphone: ${e.message ?: e.javaClass.simpleName}")
            return null
        }
        if (record.recordingState != AudioRecord.RECORDSTATE_RECORDING) {
            record.release()
            reportError("Microphone is busy or unavailable")
            return null
        }
        if (enableNoiseSuppression) {
            try {
                noiseSuppressor = NoiseSuppressor.create(record.audioSessionId)?.also { effect ->
                    effect.enabled = true
                }
            } catch (_: Exception) {
                noiseSuppressor = null
            }
        }
        lastReportedError = null
        return record
    }

    private fun releaseRecord(record: AudioRecord?) {
        try {
            noiseSuppressor?.release()
        } catch (_: Exception) {
            // Effect already gone.
        }
        noiseSuppressor = null
        if (record == null) return
        try {
            if (record.recordingState == AudioRecord.RECORDSTATE_RECORDING) record.stop()
        } catch (_: Exception) {
            // Not recording.
        }
        try {
            record.release()
        } catch (_: Exception) {
            // Already released.
        }
    }

    private fun reportError(message: String) {
        if (lastReportedError == message) return
        lastReportedError = message
        try {
            onError(message)
        } catch (_: Exception) {
            // Listener failure must not kill the audio thread.
        }
    }

    private fun emitLevel(level: Float) {
        try {
            onLevel(level)
        } catch (_: Exception) {
            // Listener failure must not kill the audio thread.
        }
    }

    companion object {
        /** 20 ms at 48 kHz mono PCM16LE: 960 samples * 2 bytes. */
        private const val CHUNK_BYTES = 1_920
        private const val LEVEL_INTERVAL_MS = 66L
    }
}
