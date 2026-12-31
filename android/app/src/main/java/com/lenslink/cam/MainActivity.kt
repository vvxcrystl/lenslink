package com.lenslink.cam

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color as AndroidColor
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.content.ContextCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import okhttp3.Request
import org.json.JSONObject
import kotlin.math.roundToInt

private const val PREFS_NAME = "lenslink_prefs"
private const val KEY_URL = "url"
private const val KEY_WIFI_URL = "wifi_url"
private const val KEY_PIN = "pin"
private const val KEY_TLS = "allow_self_signed"
private const val KEY_PRESET = "preset"
private const val PRESET_USB = "usb"
private const val PRESET_WIFI = "wifi"
private const val DEFAULT_WIFI_URL = "ws://192.168.1.100:4748/ws"

// Dark studio palette.
private val Bg = Color(0xFF0A0C0F)
private val Surface1 = Color(0xFF12161C)
private val Surface2 = Color(0xFF1A2028)
private val Outline = Color(0xFF28313C)
private val TextPrimary = Color(0xFFF2F5F8)
private val TextSecondary = Color(0xFF8D99A8)
private val Accent = Color(0xFFFFB224)
private val AccentDeep = Color(0xFF221806)
private val OnAccent = Color(0xFF1A1200)
private val Good = Color(0xFF4ADE80)
private val Warn = Color(0xFFFBBF24)
private val Bad = Color(0xFFF87171)
private val Teal = Color(0xFF2DD4BF)

private val LensLinkColors = darkColorScheme(
    primary = Accent,
    onPrimary = OnAccent,
    primaryContainer = AccentDeep,
    onPrimaryContainer = Accent,
    secondary = Teal,
    onSecondary = Color(0xFF00201C),
    background = Bg,
    onBackground = TextPrimary,
    surface = Surface1,
    onSurface = TextPrimary,
    surfaceVariant = Surface2,
    onSurfaceVariant = TextSecondary,
    outline = Outline,
    error = Bad,
    onError = Color(0xFF2A0606),
)

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(AndroidColor.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(AndroidColor.TRANSPARENT),
        )
        setContent {
            LensLinkTheme {
                LensLinkScreen(activity = this)
            }
        }
    }
}

@Composable
private fun LensLinkTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = LensLinkColors, content = content)
}

private fun sendPatch(context: Context, patch: JSONObject) {
    val intent = Intent(context, CameraStreamService::class.java).apply {
        action = CameraStreamService.ACTION_APPLY_CONTROLS
        putExtra(CameraStreamService.EXTRA_PATCH, patch.toString())
    }
    context.startService(intent)
}

private fun openAppSettings(context: Context) {
    val intent = Intent(
        Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
        Uri.fromParts("package", context.packageName, null),
    ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
    try {
        context.startActivity(intent)
    } catch (_: Exception) {
        // Settings app unavailable (rare custom ROMs).
    }
}

@Composable
private fun LensLinkScreen(activity: ComponentActivity) {
    val context = LocalContext.current
    val view = LocalView.current
    val window = activity.window
    val prefs = remember { context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE) }

    var url by rememberSaveable {
        mutableStateOf(prefs.getString(KEY_URL, Protocol.DEFAULT_WS_URL) ?: Protocol.DEFAULT_WS_URL)
    }
    var wifiUrl by rememberSaveable {
        mutableStateOf(prefs.getString(KEY_WIFI_URL, DEFAULT_WIFI_URL) ?: DEFAULT_WIFI_URL)
    }
    var pin by rememberSaveable { mutableStateOf(prefs.getString(KEY_PIN, "") ?: "") }
    var allowSelfSigned by rememberSaveable { mutableStateOf(prefs.getBoolean(KEY_TLS, false)) }
    var preset by rememberSaveable { mutableStateOf(prefs.getString(KEY_PRESET, PRESET_USB) ?: PRESET_USB) }
    var urlError by remember { mutableStateOf<String?>(null) }
    var permissionNote by remember { mutableStateOf<String?>(null) }
    var resumeTick by remember { mutableIntStateOf(0) }

    val state by StreamState.state.collectAsState()
    val live = state.running
    val controls = state.controls
    val blackout = live && controls.blackoutScreen

    // Refresh permission checks when returning from system settings.
    DisposableEffect(activity) {
        val observer = LifecycleEventObserver { _, event ->
            if (event == Lifecycle.Event.ON_RESUME) resumeTick += 1
        }
        activity.lifecycle.addObserver(observer)
        onDispose { activity.lifecycle.removeObserver(observer) }
    }
    val micGranted = remember(resumeTick, live, state.audioPermitted) {
        ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
    }

    fun persist() {
        prefs.edit()
            .putString(KEY_URL, url.trim())
            .putString(KEY_WIFI_URL, wifiUrl.trim())
            .putString(KEY_PIN, pin.trim())
            .putBoolean(KEY_TLS, allowSelfSigned)
            .putString(KEY_PRESET, preset)
            .apply()
    }

    fun startNow() {
        persist()
        val intent = Intent(context, CameraStreamService::class.java).apply {
            action = CameraStreamService.ACTION_START
            putExtra(CameraStreamService.EXTRA_URL, url.trim())
            putExtra(CameraStreamService.EXTRA_PIN, pin.trim())
            putExtra(CameraStreamService.EXTRA_ALLOW_SELF_SIGNED_TLS, allowSelfSigned)
        }
        ContextCompat.startForegroundService(context, intent)
    }

    val permissionLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { _ ->
        val cameraOk = ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
            PackageManager.PERMISSION_GRANTED
        val audioOk = ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) ==
            PackageManager.PERMISSION_GRANTED
        if (cameraOk) {
            permissionNote = if (audioOk) {
                null
            } else {
                "Microphone permission denied — video will stream without audio. Tap Audio to allow the mic."
            }
            startNow()
        } else {
            permissionNote = "Camera permission is required to stream. Allow it in app settings."
        }
    }

    val micLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            permissionNote = null
            if (StreamState.state.value.running) {
                sendPatch(context, Protocol.patch("audioEnabled" to true))
            }
        } else {
            permissionNote = "Microphone permission denied — audio stays off."
        }
    }

    fun requestStart() {
        val trimmed = url.trim()
        val validEndpoint = try {
            if (trimmed.startsWith("ws://", ignoreCase = true) ||
                trimmed.startsWith("wss://", ignoreCase = true)
            ) {
                Request.Builder().url(trimmed).build()
                true
            } else {
                false
            }
        } catch (_: IllegalArgumentException) {
            false
        }
        val error = when {
            trimmed.isEmpty() -> "Enter a WebSocket URL."
            !trimmed.startsWith("ws://", ignoreCase = true) && !trimmed.startsWith("wss://", ignoreCase = true) ->
                "URL must start with ws:// or wss://"
            !validEndpoint -> "Enter a valid host and port, e.g. ws://127.0.0.1:4748/ws"
            else -> null
        }
        urlError = error
        if (error != null) return
        permissionNote = null
        val needed = buildList {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
                add(Manifest.permission.CAMERA)
            }
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
                add(Manifest.permission.RECORD_AUDIO)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
            ) {
                add(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
        if (needed.isEmpty()) startNow() else permissionLauncher.launch(needed.toTypedArray())
    }

    fun requestStop() {
        if (!live) return
        context.startService(
            Intent(context, CameraStreamService::class.java).setAction(CameraStreamService.ACTION_STOP)
        )
    }

    // Blackout battery-saver mode: hide chrome, floor the backlight, keep the panel awake on pure black.
    DisposableEffect(blackout) {
        val controller = WindowCompat.getInsetsController(window, view)
        val attrs = window.attributes
        if (blackout) {
            window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            attrs.screenBrightness = 0.01f
            controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            attrs.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
        window.attributes = attrs
        onDispose {
            window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            val restore = window.attributes
            restore.screenBrightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE
            window.attributes = restore
            controller.show(WindowInsetsCompat.Type.systemBars())
        }
    }

    val exitBlackout = { sendPatch(context, Protocol.patch("blackoutScreen" to false)) }
    BackHandler(enabled = blackout) { exitBlackout() }

    Box(Modifier.fillMaxSize().background(Bg)) {
        if (blackout) {
            BlackoutOverlay(onExit = exitBlackout)
        } else {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .windowInsetsPadding(WindowInsets.safeDrawing)
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 18.dp, vertical = 14.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Header(state)
                ConnectionCard(
                    url = url,
                    onUrlChange = { value ->
                        url = value
                        urlError = null
                        if (preset == PRESET_WIFI) wifiUrl = value
                    },
                    pin = pin,
                    onPinChange = { pin = it },
                    allowSelfSigned = allowSelfSigned,
                    onAllowSelfSignedChange = { allowSelfSigned = it },
                    preset = preset,
                    onSelectPreset = { selected ->
                        if (!live) {
                            urlError = null
                            preset = selected
                            url = if (selected == PRESET_USB) {
                                Protocol.DEFAULT_WS_URL
                            } else {
                                wifiUrl.ifBlank { DEFAULT_WIFI_URL }
                            }
                        }
                    },
                    urlError = urlError,
                    running = live,
                )
                StreamButton(running = live, onStart = ::requestStart, onStop = ::requestStop)
                permissionNote?.let { note ->
                    NoteRow(text = note, tone = Warn, actionLabel = "App settings") { openAppSettings(context) }
                }
                if (live) {
                    ControlsCard(
                        controls = controls,
                        capabilities = state.capabilities,
                        micGranted = micGranted,
                        onFlipLens = {
                            val next = if (controls.facing == "user") "environment" else "user"
                            val patch = JSONObject().put("facing", next)
                            if (controls.deviceId != null) patch.put("deviceId", JSONObject.NULL)
                            sendPatch(context, patch)
                        },
                        onToggleTorch = {
                            sendPatch(context, Protocol.patch("torch" to !controls.torch))
                        },
                        onToggleAudio = {
                            if (controls.audioEnabled) {
                                sendPatch(context, Protocol.patch("audioEnabled" to false))
                            } else if (micGranted) {
                                sendPatch(context, Protocol.patch("audioEnabled" to true))
                            } else {
                                micLauncher.launch(Manifest.permission.RECORD_AUDIO)
                            }
                        },
                        onToggleBlackout = {
                            sendPatch(context, Protocol.patch("blackoutScreen" to !controls.blackoutScreen))
                        },
                    )
                    StreamSettingsCard(
                        controls = controls,
                        capabilities = state.capabilities,
                        onResolution = { value -> sendPatch(context, Protocol.patch("resolution" to value)) },
                        onFps = { value -> sendPatch(context, Protocol.patch("fps" to value)) },
                        onQuality = { value -> sendPatch(context, Protocol.patch("quality" to value)) },
                        onZoom = { value -> sendPatch(context, Protocol.patch("zoom" to value)) },
                        onExposure = { value -> sendPatch(context, Protocol.patch("exposureCompensation" to value)) },
                    )
                } else {
                    HintCard()
                }
                StatusCard(state)
                Spacer(Modifier.height(6.dp))
            }
        }
    }
}

// -------------------------------------------------------------------------
// Sections
// -------------------------------------------------------------------------

@Composable
private fun Header(state: StreamUiState) {
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(10.dp).clip(CircleShape).background(Accent))
                Spacer(Modifier.width(8.dp))
                Text(
                    text = "LensLink",
                    style = MaterialTheme.typography.headlineMedium,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = (-0.5).sp,
                    color = TextPrimary,
                )
            }
            Text(
                text = "ANDROID CAMERA NODE",
                style = MaterialTheme.typography.labelSmall,
                color = TextSecondary,
                letterSpacing = 1.6.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.padding(start = 18.dp),
            )
        }
        StatusPill(state)
    }
}

@Composable
private fun StatusPill(state: StreamUiState) {
    val (label, color) = when {
        !state.running -> "IDLE" to TextSecondary
        state.connectionState == ConnectionState.CONNECTED -> "LIVE" to Good
        state.connectionState == ConnectionState.RECONNECTING -> "RETRYING" to Warn
        state.connectionState == ConnectionState.CONNECTING -> "LINKING" to Warn
        else -> "OFFLINE" to Bad
    }
    Row(
        modifier = Modifier
            .clip(RoundedCornerShape(50))
            .background(Surface2)
            .border(1.dp, Outline, RoundedCornerShape(50))
            .padding(horizontal = 12.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(7.dp).clip(CircleShape).background(color))
        Spacer(Modifier.width(6.dp))
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = FontWeight.Bold,
            color = color,
            letterSpacing = 1.sp,
        )
    }
}

@Composable
private fun StudioCard(
    title: String,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(18.dp))
            .background(Surface1)
            .border(1.dp, Outline, RoundedCornerShape(18.dp))
            .padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            text = title.uppercase(),
            style = MaterialTheme.typography.labelSmall,
            color = TextSecondary,
            letterSpacing = 1.4.sp,
            fontWeight = FontWeight.SemiBold,
        )
        content()
    }
}

@Composable
private fun ConnectionCard(
    url: String,
    onUrlChange: (String) -> Unit,
    pin: String,
    onPinChange: (String) -> Unit,
    allowSelfSigned: Boolean,
    onAllowSelfSignedChange: (Boolean) -> Unit,
    preset: String,
    onSelectPreset: (String) -> Unit,
    urlError: String?,
    running: Boolean,
) {
    StudioCard(title = "Connection") {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
            PresetChip(
                text = "USB ADB (127.0.0.1)",
                selected = preset == PRESET_USB,
                enabled = !running,
                modifier = Modifier.weight(1f),
                onClick = { onSelectPreset(PRESET_USB) },
            )
            PresetChip(
                text = "Wi-Fi LAN URL",
                selected = preset == PRESET_WIFI,
                enabled = !running,
                modifier = Modifier.weight(1f),
                onClick = { onSelectPreset(PRESET_WIFI) },
            )
        }
        Text(
            text = if (preset == PRESET_USB) {
                "Run adb reverse tcp:4748 tcp:4748 on your computer once, then start. Traffic rides the USB cable."
            } else {
                "Use your computer's LAN address, for example ws://192.168.1.20:4748/ws. Phone and computer must share the network."
            },
            style = MaterialTheme.typography.bodySmall,
            color = TextSecondary,
        )
        OutlinedTextField(
            value = url,
            onValueChange = onUrlChange,
            modifier = Modifier.fillMaxWidth(),
            enabled = !running,
            singleLine = true,
            isError = urlError != null,
            label = { Text("WebSocket endpoint") },
            textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
            supportingText = urlError?.let { message -> @Composable { Text(message) } },
            keyboardOptions = KeyboardOptions(
                autoCorrectEnabled = false,
                keyboardType = KeyboardType.Uri,
                imeAction = ImeAction.Next,
            ),
            colors = studioTextFieldColors(),
        )
        OutlinedTextField(
            value = pin,
            onValueChange = onPinChange,
            modifier = Modifier.fillMaxWidth(),
            enabled = !running,
            singleLine = true,
            label = { Text("Pairing PIN (optional)") },
            textStyle = MaterialTheme.typography.bodyMedium.copy(fontFamily = FontFamily.Monospace),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword, imeAction = ImeAction.Done),
            colors = studioTextFieldColors(),
        )
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column(Modifier.weight(1f)) {
                Text("Allow self-signed TLS (wss://)", style = MaterialTheme.typography.bodyMedium, color = TextPrimary)
                Text(
                    "Accepts a local self-signed certificate from your desktop hub. Off by default; enable only for your own LAN hub.",
                    style = MaterialTheme.typography.bodySmall,
                    color = TextSecondary,
                )
            }
            Spacer(Modifier.width(12.dp))
            Switch(
                checked = allowSelfSigned,
                onCheckedChange = onAllowSelfSignedChange,
                enabled = !running,
                colors = SwitchDefaults.colors(
                    checkedThumbColor = OnAccent,
                    checkedTrackColor = Accent,
                    checkedBorderColor = Accent,
                    uncheckedThumbColor = TextSecondary,
                    uncheckedTrackColor = Surface2,
                    uncheckedBorderColor = Outline,
                    disabledCheckedTrackColor = Accent.copy(alpha = 0.4f),
                ),
            )
        }
    }
}

@Composable
private fun studioTextFieldColors() = OutlinedTextFieldDefaults.colors(
    focusedTextColor = TextPrimary,
    unfocusedTextColor = TextPrimary,
    disabledTextColor = TextSecondary,
    cursorColor = Accent,
    focusedBorderColor = Accent,
    unfocusedBorderColor = Outline,
    disabledBorderColor = Outline,
    errorBorderColor = Bad,
    focusedLabelColor = Accent,
    unfocusedLabelColor = TextSecondary,
    disabledLabelColor = TextSecondary,
    errorLabelColor = Bad,
    errorSupportingTextColor = Bad,
    focusedContainerColor = Surface2,
    unfocusedContainerColor = Surface2,
    disabledContainerColor = Surface2,
    errorContainerColor = Surface2,
)

@Composable
private fun StreamButton(running: Boolean, onStart: () -> Unit, onStop: () -> Unit) {
    if (!running) {
        Button(
            onClick = onStart,
            modifier = Modifier.fillMaxWidth().height(54.dp),
            shape = RoundedCornerShape(16.dp),
            colors = ButtonDefaults.buttonColors(
                containerColor = Accent,
                contentColor = OnAccent,
            ),
        ) {
            Text("Start Streaming", fontWeight = FontWeight.Bold, fontSize = 16.sp)
        }
    } else {
        OutlinedButton(
            onClick = onStop,
            modifier = Modifier.fillMaxWidth().height(54.dp),
            shape = RoundedCornerShape(16.dp),
            border = BorderStroke(1.dp, Bad.copy(alpha = 0.55f)),
            colors = ButtonDefaults.outlinedButtonColors(
                containerColor = Bad.copy(alpha = 0.10f),
                contentColor = Bad,
            ),
        ) {
            Text("Stop Streaming", fontWeight = FontWeight.Bold, fontSize = 16.sp)
        }
    }
}

@Composable
private fun NoteRow(text: String, tone: Color, actionLabel: String, onAction: () -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(tone.copy(alpha = 0.10f))
            .border(1.dp, tone.copy(alpha = 0.35f), RoundedCornerShape(12.dp))
            .padding(start = 12.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = text,
            color = tone,
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.weight(1f).padding(vertical = 6.dp),
        )
        TextButton(onClick = onAction) {
            Text(actionLabel, color = Accent, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
        }
    }
}

@Composable
private fun ControlsCard(
    controls: CameraControls,
    capabilities: CameraCapabilities?,
    micGranted: Boolean,
    onFlipLens: () -> Unit,
    onToggleTorch: () -> Unit,
    onToggleAudio: () -> Unit,
    onToggleBlackout: () -> Unit,
) {
    StudioCard(title = "Quick controls") {
        val torchSupported = capabilities?.torchSupported == true
        val torchOn = controls.torch && torchSupported
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            ControlTile(
                label = "LENS",
                value = if (controls.facing == "user") "Front" else "Back",
                caption = "Tap to flip",
                modifier = Modifier.weight(1f),
                onClick = onFlipLens,
            )
            ControlTile(
                label = "TORCH",
                value = if (torchOn) "On" else "Off",
                caption = when {
                    capabilities == null -> "Checking camera…"
                    !torchSupported -> "Not on this lens"
                    controls.torch -> "Tap to turn off"
                    else -> "Tap to turn on"
                },
                active = torchOn,
                enabled = capabilities != null && torchSupported,
                modifier = Modifier.weight(1f),
                onClick = onToggleTorch,
            )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            ControlTile(
                label = "AUDIO",
                value = if (controls.audioEnabled) "On" else "Off",
                caption = when {
                    controls.audioEnabled -> "48 kHz · mono PCM16"
                    micGranted -> "Tap to enable mic"
                    else -> "Needs mic permission"
                },
                active = controls.audioEnabled,
                modifier = Modifier.weight(1f),
                onClick = onToggleAudio,
            )
            ControlTile(
                label = "BLACKOUT",
                value = if (controls.blackoutScreen) "On" else "Off",
                caption = if (controls.blackoutScreen) "Tap screen to exit" else "Dim panel, keep streaming",
                active = controls.blackoutScreen,
                modifier = Modifier.weight(1f),
                onClick = onToggleBlackout,
            )
        }
    }
}

@Composable
private fun ControlTile(
    label: String,
    value: String,
    caption: String,
    modifier: Modifier = Modifier,
    active: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(14.dp)
    val background = if (active) AccentDeep else Surface2
    val borderColor = if (active) Accent.copy(alpha = 0.7f) else Outline
    Column(
        modifier = modifier
            .alpha(if (enabled) 1f else 0.45f)
            .clip(shape)
            .background(background)
            .border(1.dp, borderColor, shape)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(2.dp),
    ) {
        Text(
            text = label,
            style = MaterialTheme.typography.labelSmall,
            color = if (active) Accent else TextSecondary,
            letterSpacing = 1.2.sp,
            fontWeight = FontWeight.SemiBold,
        )
        Text(
            text = value,
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.Bold,
            color = if (active) Accent else TextPrimary,
            maxLines = 1,
        )
        Text(
            text = caption,
            style = MaterialTheme.typography.labelSmall,
            color = TextSecondary,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun StreamSettingsCard(
    controls: CameraControls,
    capabilities: CameraCapabilities?,
    onResolution: (String) -> Unit,
    onFps: (Int) -> Unit,
    onQuality: (Double) -> Unit,
    onZoom: (Double) -> Unit,
    onExposure: (Double) -> Unit,
) {
    val zoomMax = (capabilities?.zoomMax ?: 1.0).coerceAtLeast(1.0)
    val exposureSupported = capabilities?.exposureSupported == true
    StudioCard(title = "Stream tuning") {
        Text("Resolution", style = MaterialTheme.typography.bodySmall, color = TextSecondary)
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Protocol.RESOLUTION_PRESETS.forEach { preset ->
                SegmentedChip(
                    text = preset,
                    selected = controls.resolution == preset,
                    onClick = { onResolution(preset) },
                )
            }
        }
        Text("Frame rate target", style = MaterialTheme.typography.bodySmall, color = TextSecondary)
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(8.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Protocol.FPS_PRESETS.forEach { fps ->
                SegmentedChip(
                    text = "$fps fps",
                    selected = controls.fps == fps,
                    onClick = { onFps(fps) },
                )
            }
        }
        SliderRow(
            label = "JPEG quality",
            valueLabel = "${(controls.quality * 100.0).roundToInt()}%",
            value = (controls.quality * 100.0).toFloat().coerceIn(30f, 98f),
            range = 30f..98f,
            onValueChange = { raw ->
                val percent = raw.roundToInt().coerceIn(30, 98)
                if (percent != (controls.quality * 100.0).roundToInt()) {
                    onQuality(percent / 100.0)
                }
            },
        )
        if (zoomMax > 1.05) {
            val shownZoom = controls.zoom.coerceIn(1.0, zoomMax)
            SliderRow(
                label = "Zoom",
                valueLabel = "${(shownZoom * 10.0).roundToInt() / 10.0}×",
                value = shownZoom.toFloat().coerceIn(1f, zoomMax.toFloat()),
                range = 1f..zoomMax.toFloat(),
                onValueChange = { raw ->
                    val stepped = (raw * 20f).roundToInt() / 20.0
                    val clamped = stepped.coerceIn(1.0, zoomMax)
                    if (clamped != controls.zoom) onZoom(clamped)
                },
            )
        }
        if (exposureSupported) {
            val ev = controls.exposureCompensation
            val evLabel = (if (ev > 0.0) "+" else "") + ((ev * 10.0).roundToInt() / 10.0) + " EV"
            SliderRow(
                label = "Exposure",
                valueLabel = evLabel,
                value = ev.toFloat().coerceIn(-2f, 2f),
                range = -2f..2f,
                onValueChange = { raw ->
                    val stepped = (raw * 4f).roundToInt() / 4.0
                    if (stepped != controls.exposureCompensation) onExposure(stepped)
                },
            )
        }
    }
}

@Composable
private fun SliderRow(
    label: String,
    valueLabel: String,
    value: Float,
    range: ClosedFloatingPointRange<Float>,
    onValueChange: (Float) -> Unit,
) {
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text(label, style = MaterialTheme.typography.bodySmall, color = TextSecondary, modifier = Modifier.weight(1f))
            Text(
                text = valueLabel,
                style = MaterialTheme.typography.labelMedium,
                color = TextPrimary,
                fontWeight = FontWeight.SemiBold,
                fontFamily = FontFamily.Monospace,
            )
        }
        Slider(
            value = value,
            onValueChange = onValueChange,
            valueRange = range,
            colors = SliderDefaults.colors(
                thumbColor = Accent,
                activeTrackColor = Accent,
                inactiveTrackColor = Surface2,
                activeTickColor = Accent,
                inactiveTickColor = Outline,
            ),
        )
    }
}

@Composable
private fun PresetChip(
    text: String,
    selected: Boolean,
    enabled: Boolean,
    modifier: Modifier = Modifier,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(12.dp)
    Box(
        modifier = modifier
            .alpha(if (enabled) 1f else 0.55f)
            .clip(shape)
            .background(if (selected) AccentDeep else Surface2)
            .border(1.dp, if (selected) Accent else Outline, shape)
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 11.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = text,
            color = if (selected) Accent else TextPrimary,
            style = MaterialTheme.typography.labelMedium,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
    }
}

@Composable
private fun SegmentedChip(
    text: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(50)
    Box(
        modifier = Modifier
            .clip(shape)
            .background(if (selected) AccentDeep else Surface2)
            .border(1.dp, if (selected) Accent else Outline, shape)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 7.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = text,
            color = if (selected) Accent else TextPrimary,
            style = MaterialTheme.typography.labelSmall,
            fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
            letterSpacing = 0.4.sp,
        )
    }
}

@Composable
private fun HintCard() {
    StudioCard(title = "Getting live") {
        HintStep(number = "1", text = "USB: plug in the phone, run adb reverse tcp:4748 tcp:4748 on the computer, pick USB ADB, then Start Streaming.")
        HintStep(number = "2", text = "Wi-Fi: start the LensLink desktop hub, choose Wi-Fi LAN URL and enter the computer's IP on port 4748.")
        HintStep(number = "3", text = "Once paired, the desktop studio can steer lens, zoom, torch, quality and audio. Blackout dims the phone while the stream keeps running with the screen off.")
    }
}

@Composable
private fun HintStep(number: String, text: String) {
    Row(horizontalArrangement = Arrangement.spacedBy(10.dp), verticalAlignment = Alignment.Top) {
        Box(
            modifier = Modifier
                .size(22.dp)
                .clip(CircleShape)
                .background(Surface2)
                .border(1.dp, Outline, CircleShape),
            contentAlignment = Alignment.Center,
        ) {
            Text(number, style = MaterialTheme.typography.labelSmall, color = Accent, fontWeight = FontWeight.Bold)
        }
        Text(text, style = MaterialTheme.typography.bodySmall, color = TextSecondary, modifier = Modifier.weight(1f))
    }
}

@Composable
private fun StatusCard(state: StreamUiState) {
    StudioCard(title = "Stream status") {
        InfoRow(
            label = "Status",
            value = state.statusDetail.ifBlank { if (state.running) "Starting…" else "Idle" },
            valueColor = when {
                state.connected -> Good
                state.running && state.connectionState == ConnectionState.RECONNECTING -> Warn
                else -> TextPrimary
            },
        )
        InfoRow(label = "Endpoint", value = state.endpoint, mono = true)
        InfoRow(label = "Frames sent", value = state.framesSent.toString(), mono = true)
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                text = "Audio level",
                style = MaterialTheme.typography.bodySmall,
                color = TextSecondary,
                modifier = Modifier.width(96.dp),
            )
            Box(
                modifier = Modifier
                    .weight(1f)
                    .height(8.dp)
                    .clip(RoundedCornerShape(50))
                    .background(Surface2),
            ) {
                // RMS is shown with 4x visual gain so normal speech is clearly visible.
                val level = (state.audioLevel * 4f).coerceIn(0f, 1f)
                if (level > 0.01f) {
                    Box(
                        modifier = Modifier
                            .fillMaxHeight()
                            .fillMaxWidth(level)
                            .clip(RoundedCornerShape(50))
                            .background(if (level > 0.88f) Bad else Teal),
                    )
                }
            }
        }
        state.lastError?.let { error ->
            Text(
                text = error,
                color = Bad,
                style = MaterialTheme.typography.bodySmall,
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .background(Bad.copy(alpha = 0.08f))
                    .padding(horizontal = 10.dp, vertical = 8.dp),
            )
        }
    }
}

@Composable
private fun InfoRow(label: String, value: String, mono: Boolean = false, valueColor: Color = TextPrimary) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
        Text(
            text = label,
            style = MaterialTheme.typography.bodySmall,
            color = TextSecondary,
            modifier = Modifier.width(96.dp),
        )
        Text(
            text = value,
            style = MaterialTheme.typography.bodySmall,
            color = valueColor,
            fontFamily = if (mono) FontFamily.Monospace else FontFamily.Default,
            fontWeight = if (mono) FontWeight.Normal else FontWeight.Medium,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun BlackoutOverlay(onExit: () -> Unit) {
    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black)
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
                onClick = onExit,
            ),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = "Tap anywhere to exit blackout",
            color = Color(0xFF23272E),
            style = MaterialTheme.typography.bodySmall,
        )
    }
}
