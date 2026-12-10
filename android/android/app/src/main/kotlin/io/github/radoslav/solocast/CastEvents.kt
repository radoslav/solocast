package io.github.radoslav.solocast

import android.os.Handler
import android.os.Looper
import io.flutter.plugin.common.EventChannel

object CastEvents {
    private val main = Handler(Looper.getMainLooper())
    private val volumeLock = Any()
    private val volumeSync = VolumeSync()
    var sink: EventChannel.EventSink? = null

    fun status(code: String, profile: String? = null) {
        CastNotifier.status(code, profile)
        emit(mapOf("type" to "status", "code" to code, "text" to CastNotice.statusText(code, profile)))
    }

    fun localVolume(level: Int): Long {
        synchronized(volumeLock) {
            val local = volumeSync.local(level)
            applyVolume(local.level)
            return local.seq
        }
    }

    fun volume(level: Int, revision: Long, ack: Long? = null) {
        synchronized(volumeLock) {
            val current = volumeSync.remote(level, revision, ack)
            if (current != null) {
                applyVolume(current)
            }
        }
    }

    fun resetVolume() {
        synchronized(volumeLock) {
            volumeSync.reset()
        }
    }

    fun ended(code: String) {
        resetVolume()
        emit(mapOf("type" to "ended", "code" to code, "text" to Protocol.label(code)))
    }

    private fun applyVolume(level: Int) {
        CastNotifier.volume(level)
        emit(mapOf("type" to "volume", "level" to level))
    }

    private fun emit(event: Map<String, Any>) {
        main.post { sink?.success(event) }
    }
}
