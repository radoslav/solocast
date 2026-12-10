package io.github.radoslav.solocast

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

class CastStopReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            CastNotifier.ACTION_STOP -> CastService.stop()
            CastNotifier.ACTION_DOWN -> CastNotifier.adjust(-CastNotice.STEP)
            CastNotifier.ACTION_UP -> CastNotifier.adjust(CastNotice.STEP)
        }
    }
}
