package io.github.radoslav.solocast

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.drawable.Icon
import android.os.Build
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

object CastNotifier {
    const val ACTION_STOP = "io.github.radoslav.solocast.STOP"
    const val ACTION_DOWN = "io.github.radoslav.solocast.VOLUME_DOWN"
    const val ACTION_UP = "io.github.radoslav.solocast.VOLUME_UP"
    const val ID = 41

    private const val CHANNEL_ID = "solocast-shade-2"
    private const val UNKNOWN = -1
    private val oldChannels = listOf("solocast", "solocast-cast", "solocast-live", "solocast-status", "solocast-shade")

    private val status = AtomicReference(CastNotice.CONNECTING)
    private val volume = AtomicInteger(UNKNOWN)
    private var context: Context? = null

    fun attach(context: Context) {
        val app = context.applicationContext
        this.context = app
        status.set(CastNotice.statusText(null))
        volume.set(UNKNOWN)
        val manager = app.getSystemService(NotificationManager::class.java)
        oldChannels.forEach { id ->
            if (manager.getNotificationChannel(id) != null) {
                manager.deleteNotificationChannel(id)
            }
        }
        channel(app)
    }

    fun clear() {
        status.set(CastNotice.statusText(null))
        volume.set(UNKNOWN)
        context = null
    }

    fun status(code: String, profile: String? = null) {
        status.set(CastNotice.statusText(code, profile))
        refresh()
    }

    fun volume(level: Int) {
        if (level !in 0..Protocol.MAX_VOLUME) {
            return
        }
        volume.set(level)
        refresh()
    }

    fun adjust(delta: Int) {
        val next = CastNotice.step(level(), delta) ?: return
        CastService.volume(next)
    }

    fun level(): Int? = volume.get().takeIf { it >= 0 }

    fun text(): String = status.get()

    private fun contentText(context: Context): String {
        val value = text()
        return if (value == CastNotice.CONNECTING) {
            context.getString(R.string.notification_status_connecting)
        } else {
            value
        }
    }

    fun build(context: Context): Notification {
        val builder = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_solocast)
            .setContentTitle(context.getString(R.string.notification_title))
            .setContentText(contentText(context))
            .setContentIntent(open(context))
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setCategory(Notification.CATEGORY_SERVICE)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }
        builder.addAction(action(context, R.drawable.ic_stat_stop, context.getString(R.string.notification_action_stop), ACTION_STOP, 2))
        if (level() != null) {
            builder.addAction(action(context, R.drawable.ic_stat_down, "−", ACTION_DOWN, 3))
            builder.addAction(action(context, R.drawable.ic_stat_up, "+", ACTION_UP, 4))
        }
        return builder.build()
    }

    fun snapshot(): Map<String, Any> {
        val casting = CastService.isCasting()
        val payload = mutableMapOf<String, Any>(
            "casting" to casting,
            "status" to if (casting) text() else "",
        )
        val level = if (casting) level() else null
        if (level != null) {
            payload["volume"] = level
        }
        return payload
    }

    private fun refresh() {
        val ctx = context ?: return
        if (!CastService.isCasting()) {
            return
        }
        ctx.getSystemService(NotificationManager::class.java).notify(ID, build(ctx))
    }

    private fun channel(context: Context) {
        val channel = NotificationChannel(
            CHANNEL_ID,
            context.getString(R.string.notification_channel_name),
            NotificationManager.IMPORTANCE_LOW,
        )
        channel.setSound(null, null)
        channel.enableVibration(false)
        channel.setShowBadge(false)
        channel.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        context.getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }

    private fun action(context: Context, icon: Int, title: String, name: String, request: Int): Notification.Action {
        return Notification.Action.Builder(Icon.createWithResource(context, icon), title, control(context, name, request)).build()
    }

    private fun open(context: Context): PendingIntent {
        val intent = Intent(context, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
        return PendingIntent.getActivity(
            context,
            1,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun control(context: Context, action: String, request: Int): PendingIntent {
        val intent = Intent(context, CastStopReceiver::class.java).setAction(action)
        return PendingIntent.getBroadcast(
            context,
            request,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
}
