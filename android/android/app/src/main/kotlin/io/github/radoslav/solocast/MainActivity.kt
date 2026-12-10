package io.github.radoslav.solocast

import android.Manifest
import android.app.Activity
import android.content.pm.PackageManager
import android.media.projection.MediaProjectionConfig
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import androidx.activity.result.contract.ActivityResultContracts
import io.flutter.embedding.android.FlutterFragmentActivity
import io.flutter.embedding.engine.FlutterEngine
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodChannel

class MainActivity : FlutterFragmentActivity() {
    private val projectionLauncher =
        registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
            CastService.onProjectionResult(this, result.resultCode, result.data)
        }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        current = this
    }

    override fun onResume() {
        super.onResume()
        current = this
    }

    override fun onDestroy() {
        if (current == this) {
            current = null
        }
        super.onDestroy()
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, CHANNEL).setMethodCallHandler { call, result ->
            when (call.method) {
                "start" -> {
                    val host = call.argument<String>("host")
                    val port = call.argument<Int>("port")
                    if (host.isNullOrBlank() || port == null || port !in 1..65535) {
                        result.error("bad", "bad address", null)
                        return@setMethodCallHandler
                    }
                    val codec = call.argument<String>("codec") ?: "opus"
                    val token = call.argument<String>("token")
                    if (!Protocol.isCodec(codec) || !CastService.prepare(host, port, codec, token)) {
                        result.error("busy", "cast in progress", null)
                        return@setMethodCallHandler
                    }
                    result.success(null)
                    launchProjection()
                }
                "stop" -> {
                    CastService.stop()
                    result.success(null)
                }
                "volume" -> {
                    val level = call.argument<Int>("level")
                    if (level == null || level !in 0..150) {
                        result.error("bad", "invalid volume", null)
                        return@setMethodCallHandler
                    }
                    CastService.volume(level)
                    result.success(null)
                }
                "state" -> result.success(CastNotifier.snapshot())
                else -> result.notImplemented()
            }
        }
        EventChannel(flutterEngine.dartExecutor.binaryMessenger, EVENTS).setStreamHandler(
            object : EventChannel.StreamHandler {
                override fun onListen(arguments: Any?, events: EventChannel.EventSink?) {
                    CastEvents.sink = events
                }

                override fun onCancel(arguments: Any?) {
                    CastEvents.sink = null
                }
            },
        )
    }

    fun launchProjection() {
        val missing = mutableListOf<String>()
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            missing.add(Manifest.permission.RECORD_AUDIO)
        }
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            missing.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (missing.isNotEmpty()) {
            requestPermissions(missing.toTypedArray(), NOTIFICATION_REQUEST)
            return
        }
        openProjection()
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray,
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode != NOTIFICATION_REQUEST || !CastService.awaitingConsent()) {
            return
        }
        val audio = permissions.indexOf(Manifest.permission.RECORD_AUDIO)
        if (audio >= 0 && grantResults.getOrNull(audio) != PackageManager.PERMISSION_GRANTED) {
            CastService.denyConsent("permission_denied")
            return
        }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            CastService.denyConsent("permission_denied")
            return
        }
        openProjection()
    }

    private fun openProjection() {
        if (!CastService.awaitingConsent()) {
            return
        }
        val manager = getSystemService(MediaProjectionManager::class.java)
        if (manager == null) {
            CastService.denyConsent("media_failed")
            return
        }
        val intent = if (Build.VERSION.SDK_INT >= 34) {
            manager.createScreenCaptureIntent(MediaProjectionConfig.createConfigForDefaultDisplay())
        } else {
            manager.createScreenCaptureIntent()
        }
        try {
            projectionLauncher.launch(intent)
        } catch (_: Exception) {
            CastService.denyConsent("media_failed")
        }
    }

    companion object {
        private const val CHANNEL = "io.github.radoslav.solocast/cast"
        private const val EVENTS = "io.github.radoslav.solocast/cast_events"
        private const val NOTIFICATION_REQUEST = 1
        var current: MainActivity? = null
    }
}
