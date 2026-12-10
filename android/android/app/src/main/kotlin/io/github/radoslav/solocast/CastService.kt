package io.github.radoslav.solocast

import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.ServiceInfo
import android.media.AudioRecord
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import java.io.IOException
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.locks.ReentrantLock

class CastService : Service() {
    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (running.get()) {
            return START_NOT_STICKY
        }
        val host = intent?.getStringExtra(EXTRA_HOST)
        val port = intent?.getIntExtra(EXTRA_PORT, 0) ?: 0
        val resultCode = intent?.getIntExtra(EXTRA_RESULT, 0) ?: 0
        val data = if (Build.VERSION.SDK_INT >= 33) {
            intent?.getParcelableExtra(EXTRA_DATA, Intent::class.java)
        } else {
            @Suppress("DEPRECATION")
            intent?.getParcelableExtra(EXTRA_DATA)
        }
        val codec = intent?.getStringExtra(EXTRA_CODEC) ?: "opus"
        val token = intent?.getStringExtra(EXTRA_TOKEN)
        if (host.isNullOrBlank() || port !in 1..65535 || data == null || !Protocol.isCodec(codec)) {
            stopSelf()
            return START_NOT_STICKY
        }
        resetVolume()
        CastNotifier.attach(this)
        try {
            startForeground(
                CastNotifier.ID,
                CastNotifier.build(this),
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION,
            )
        } catch (err: Exception) {
            Log.e("SoloCast", "startForeground failed", err)
            CastNotifier.clear()
            CastEvents.ended("media_failed")
            stopSelf()
            return START_NOT_STICKY
        }
        running.set(true)
        thread = Thread({
            var code: String? = null
            try {
                code = run(host, port, resultCode, data, codec, token?.ifBlank { null })
            } finally {
                running.set(false)
                stopForeground(STOP_FOREGROUND_REMOVE)
                CastNotifier.clear()
                resetVolume()
                if (code != null) {
                    CastEvents.ended(code)
                }
                stopSelf()
            }
        }, "solocast-cast")
        thread?.start()
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        stop()
        super.onDestroy()
    }

    private fun run(host: String, port: Int, resultCode: Int, data: Intent, codec: String, token: String?): String? {
        val mine = sessionGeneration.incrementAndGet()
        stopMode.set(NONE)
        phase.set(CONNECTING)
        var socket: Socket? = null
        var signal: SignalClient? = null
        var peer = 0L
        var encoder: MediaEncoder? = null
        var opusEncoder = 0L
        var record: AudioRecord? = null
        var projection: MediaProjection? = null
        var gather: Thread? = null
        val ended = AtomicReference<String?>(null)
        val session = CastSession(codec, Protocol.newId(), Protocol.newId()) { System.currentTimeMillis() }
        activeSession.set(session)
        try {
            NativeMedia.arm()
            val manager = getSystemService(MediaProjectionManager::class.java)
            val capture = manager.getMediaProjection(resultCode, data) ?: throw ProtocolException("media_failed")
            projection = capture
            capture.registerCallback(object : MediaProjection.Callback() {
                override fun onStop() {
                    if (sessionGeneration.get() != mine) {
                        return
                    }
                    if (phase.get() == CASTING || phase.get() == FINISHING) {
                        fail(ended, "media_failed")
                    } else {
                        stop()
                    }
                }
            }, Handler(Looper.getMainLooper()))
            val gatherError = AtomicReference<Throwable?>(null)
            if (codec != "opus") {
                gather = Thread {
                    try {
                        peer = NativeMedia.gather(codec, "")
                        activePeer.set(peer)
                    } catch (err: Throwable) {
                        gatherError.set(err)
                    }
                }
                gather.start()
            }
            socket = HostResolver.connect(this, host, port) { stopMode.get() == ABORT || ended.get() != null }
            signal = SignalClient(socket, { message -> onSignal(session, ended, message) }, { code ->
                if (stopMode.get() == ABORT && phase.get() != FINISHING) {
                    fail(ended, "")
                } else {
                    fail(ended, code)
                }
            })
            activeSignal.set(signal)
            resetVolume()
            signal.start()
            signal.write(Protocol.hello(codec, token))
            if (!waitUntil(ended, Protocol.HELLO_TIMEOUT_MS) { session.phase != CastSession.Phase.Handshake || ended.get() != null }) {
                throw ProtocolException("hello_timeout")
            }
            throwIfEnded(ended)
            if (session.phase != CastSession.Phase.Negotiating) {
                throw ProtocolException(session.failure ?: "invalid_state")
            }
            ready.set(true)
            if (codec == "opus") {
                val name = session.opusProfile ?: throw ProtocolException("invalid_message")
                gather = Thread {
                    try {
                        peer = NativeMedia.gather(codec, name)
                        activePeer.set(peer)
                    } catch (err: Throwable) {
                        gatherError.set(err)
                    }
                }
                gather.start()
            }
            gather?.join(Protocol.GATHER_TIMEOUT_MS)
            if (gather?.isAlive == true) {
                NativeMedia.cancelGather()
                gather.join(1000)
                throw ProtocolException("gather_timeout")
            }
            gatherError.get()?.let { throw it }
            val rawSdp = NativeMedia.offer(peer)
            val sdp = if (codec == "opus") Sdp.applyOpus(rawSdp, session.opusProfile!!) else rawSdp
            val profile = Sdp.validateOffer(codec, sdp, session.opusProfile)
            if ((applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
                Log.i("SoloCast", "offer codec=$codec ${candidateSummary(sdp)}")
            }
            session.armNegotiation()
            signal.write(Protocol.offer(session.sessionId, session.offerId, codec, sdp, session.opusProfile))
            if (!waitUntil(ended, Protocol.ANSWER_TIMEOUT_MS) { session.answerSdp != null || session.failure != null || ended.get() != null }) {
                throw ProtocolException(session.poll() ?: "answer_timeout")
            }
            throwIfEnded(ended)
            val answer = session.answerSdp ?: throw ProtocolException(session.failure ?: "answer_timeout")
            val resolved = HostResolver.rewriteLocal(this, answer) { stopMode.get() == ABORT }
            if ((applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0) {
                Log.i("SoloCast", "answer codec=$codec candidates=${candidateSummary(resolved)}")
            }
            val answerProfile = Sdp.validateAnswer(codec, profile, resolved)
            if (codec == "opus" && answerProfile.payloadType == null) {
                throw ProtocolException("invalid_answer")
            }
            NativeMedia.setAnswer(peer, resolved)
            val ice = Thread {
                try {
                    NativeMedia.waitConnected(peer, Protocol.ICE_TIMEOUT_MS.toInt())
                } catch (err: Throwable) {
                    fail(ended, codeOf(err))
                }
            }
            ice.start()
            val opened = Thread {
                val ok = NativeMedia.waitOpen(peer, Protocol.DATACHANNEL_TIMEOUT_MS.toInt())
                if (!ok && ended.get() == null && stopMode.get() != ABORT) {
                    fail(ended, if (codec == "flac") "datachannel_timeout" else "media_failed")
                }
            }
            opened.start()
            if (!waitUntil(ended, Protocol.ACTIVE_TIMEOUT_MS) { session.active || session.failure != null || ended.get() != null }) {
                throw ProtocolException(session.poll() ?: "active_timeout")
            }
            ice.join(Protocol.ICE_TIMEOUT_MS)
            opened.join(Protocol.DATACHANNEL_TIMEOUT_MS)
            throwIfEnded(ended)
            if (!session.active) {
                throw ProtocolException(session.failure ?: "active_timeout")
            }
            session.markCasting()
            phase.set(CASTING)
            Log.i("SoloCast", "casting codec=$codec")
            CastEvents.status("casting")
            val frameBytes = if (codec == "opus") OpusProfiles.require(session.opusProfile!!).frameBytes else PlaybackCapture.FRAME_BYTES
            record = PlaybackCapture.open(this, capture, codec, frameBytes)
            record.startRecording()
            if (codec == "opus") {
                opusEncoder = NativeMedia.createEncoder(OpusProfiles.require(session.opusProfile!!).frameMs)
                pumpOpus(record, peer, opusEncoder, signal, ended, frameBytes)
            } else {
                encoder = MediaEncoder.flac()
                pumpFlac(record, peer, encoder, ended)
            }
            if (ended.get() == null && stopMode.get() == CLEAN) {
                phase.set(FINISHING)
                finish(codec, peer, encoder, session, signal, ended, ::waitUntil)
            }
        } catch (err: Throwable) {
            Log.e("SoloCast", "cast failed ${codeOf(err)}", err)
            if (ended.get() == null) {
                fail(ended, if (stopMode.get() == ABORT) "" else codeOf(err))
            }
        } finally {
            ready.set(false)
            NativeMedia.cancelGather()
            gather?.join(1000)
            activeSignal.set(null)
            activePeer.set(0)
            activeSession.set(null)
            if (record != null) {
                try {
                    record.stop()
                } catch (_: Exception) {
                }
                record.release()
            }
            encoder?.close()
            if (opusEncoder != 0L) {
                NativeMedia.destroyEncoder(opusEncoder)
            }
            if (peer != 0L) {
                NativeMedia.closePeer(peer)
            }
            try {
                socket?.close()
            } catch (_: IOException) {
            }
            signal?.close()
            projection?.stop()
            phase.set(IDLE)
            stopMode.set(NONE)
            Log.i("SoloCast", "ended ${ended.get() ?: "none"}")
        }
        return ended.get()
    }

    private fun onSignal(session: CastSession, ended: AtomicReference<String?>, message: ServerMessage) {
        when (message) {
            is ServerMessage.Volume -> CastEvents.volume(message.level, message.revision, message.ack)
            is ServerMessage.Snapshot -> {
                if (message.level != null && message.revision != null) {
                    CastEvents.volume(message.level, message.revision)
                }
            }
            is ServerMessage.Error -> {
                Log.e("SoloCast", "error code=${message.code} fatal=${message.fatal} profile=${message.profile} text=${message.message}")
                if (!message.fatal) CastEvents.status(message.code)
            }
            else -> Unit
        }
        session.onServer(message)
        session.failure?.let {
            Log.e("SoloCast", "server failure $it")
            fail(ended, it, session.errorProfile)
        }
        session.poll()?.let { fail(ended, it) }
        wake()
    }

    private fun candidateSummary(sdp: String): String {
        return sdp.lineSequence().filter {
            it.startsWith("a=candidate:") || it.startsWith("m=") || it.startsWith("a=fmtp:") || it.startsWith("a=rtcp-fb:")
        }.joinToString(" | ")
    }

    private fun waitUntil(ended: AtomicReference<String?>, timeoutMs: Long, ready: () -> Boolean): Boolean {
        val deadline = System.currentTimeMillis() + timeoutMs
        gate.lock()
        try {
            while (!ready() && ended.get() == null && stopMode.get() != ABORT) {
                val left = deadline - System.currentTimeMillis()
                if (left <= 0) {
                    return false
                }
                awake.await(left, TimeUnit.MILLISECONDS)
            }
        } finally {
            gate.unlock()
        }
        if (stopMode.get() == ABORT && ended.get() == null) {
            throw ProtocolException("stopped")
        }
        return ready()
    }

    private fun throwIfEnded(ended: AtomicReference<String?>) {
        val code = ended.get()
        if (code != null) {
            throw ProtocolException(code)
        }
        if (stopMode.get() == ABORT) {
            throw ProtocolException("stopped")
        }
    }

    private fun fail(ended: AtomicReference<String?>, code: String, profile: String? = null) {
        if (ended.compareAndSet(null, code)) {
            stopMode.set(ABORT)
            if (code.isNotEmpty()) {
                CastEvents.status(code, profile)
            }
            activeSignal.get()?.close()
            val peer = activePeer.get()
            if (peer != 0L) {
                NativeMedia.cancel(peer)
            }
            HostResolver.cancel()
            wake()
        }
    }

    private fun codeOf(err: Throwable): String {
        return when (err) {
            is ProtocolException -> if (err.code == "stopped") "" else err.code
            is SocketTimeoutException -> "connect_timeout"
            is UnknownHostException -> "connection_closed"
            is IllegalStateException -> when (err.message) {
                "stopped" -> ""
                in ProtocolLabels -> err.message ?: "media_failed"
                else -> "media_failed"
            }
            else -> "media_failed"
        }
    }

    companion object {
        private const val EXTRA_HOST = "host"
        private const val EXTRA_PORT = "port"
        private const val EXTRA_RESULT = "result"
        private const val EXTRA_DATA = "data"
        private const val EXTRA_CODEC = "codec"
        private const val EXTRA_TOKEN = "token"
        internal const val NONE = 0
        internal const val ABORT = 1
        internal const val CLEAN = 2
        private const val IDLE = 0
        private const val CONNECTING = 1
        private const val CASTING = 2
        private const val FINISHING = 3
        private val running = AtomicBoolean(false)
        private val ready = AtomicBoolean(false)
        private val phase = AtomicInteger(IDLE)
        private val sessionGeneration = AtomicInteger(0)
        internal val stopMode = AtomicInteger(NONE)
        private val gate = ReentrantLock()
        private val awake = gate.newCondition()
        private val activeSignal = AtomicReference<SignalClient?>(null)
        private val activePeer = AtomicReference(0L)
        private val activeSession = AtomicReference<CastSession?>(null)
        internal val sentFrames = AtomicBoolean(false)
        internal val lastSeq = AtomicInteger(0)
        internal val lastStamp = AtomicReference(0L)
        internal val flacIndex = AtomicReference(0L)
        private var pendingHost = ""
        private var pendingPort = 0
        private var pendingCodec = "opus"
        private var pendingToken: String? = null
        private val awaiting = AtomicBoolean(false)
        private var thread: Thread? = null
        private val volumeExecutor = Executors.newSingleThreadScheduledExecutor()
        private var volumeTask: java.util.concurrent.ScheduledFuture<*>? = null

        fun prepare(host: String, port: Int, codec: String, token: String?): Boolean {
            if (running.get() || awaiting.get() || !Protocol.isCodec(codec)) {
                return false
            }
            pendingHost = host
            pendingPort = port
            pendingCodec = codec
            pendingToken = token?.ifBlank { null }
            awaiting.set(true)
            return true
        }

        fun awaitingConsent(): Boolean = awaiting.get()

        fun denyConsent(code: String) {
            if (!awaiting.compareAndSet(true, false)) {
                return
            }
            CastEvents.ended(code)
        }

        fun onProjectionResult(context: Context, resultCode: Int, data: Intent?) {
            if (!awaiting.compareAndSet(true, false)) {
                return
            }
            if (resultCode != android.app.Activity.RESULT_OK || data == null) {
                CastEvents.ended("")
                return
            }
            val intent = Intent(context, CastService::class.java)
                .putExtra(EXTRA_HOST, pendingHost)
                .putExtra(EXTRA_PORT, pendingPort)
                .putExtra(EXTRA_RESULT, resultCode)
                .putExtra(EXTRA_DATA, data)
                .putExtra(EXTRA_CODEC, pendingCodec)
            if (!pendingToken.isNullOrBlank()) {
                intent.putExtra(EXTRA_TOKEN, pendingToken)
            }
            try {
                context.startForegroundService(intent)
            } catch (err: Exception) {
                Log.e("SoloCast", "startForegroundService failed", err)
                CastEvents.ended("media_failed")
            }
        }

        fun isCasting(): Boolean = running.get()

        fun volume(level: Int) {
            val signal = activeSignal.get()
            if (!ready.get() || signal == null || level !in 0..Protocol.MAX_VOLUME) {
                return
            }
            val seq = CastEvents.localVolume(level)
            enqueueVolume(signal, level, seq)
        }

        private fun enqueueVolume(signal: SignalClient, level: Int, seq: Long) {
            synchronized(volumeExecutor) {
                volumeTask?.cancel(false)
                volumeTask = volumeExecutor.schedule({
                    try {
                        signal.write(Protocol.volume(level, seq))
                    } catch (_: Exception) {
                    }
                }, 150, TimeUnit.MILLISECONDS)
            }
        }

        private fun resetVolume() {
            synchronized(volumeExecutor) {
                volumeTask?.cancel(false)
                volumeTask = null
            }
            CastEvents.resetVolume()
        }

        fun stop() {
            if (awaiting.compareAndSet(true, false)) {
                CastEvents.ended("")
                return
            }
            if (phase.get() == CASTING) {
                stopMode.compareAndSet(NONE, CLEAN)
                wake()
                return
            }
            if (phase.get() == FINISHING) {
                return
            }
            stopMode.set(ABORT)
            activeSignal.get()?.close()
            val peer = activePeer.get()
            if (peer != 0L) {
                NativeMedia.cancel(peer)
                NativeMedia.cancelGather()
            }
            HostResolver.cancel()
            wake()
        }

        private fun wake() {
            gate.lock()
            try {
                awake.signalAll()
            } finally {
                gate.unlock()
            }
        }
    }
}

private val ProtocolLabels = setOf(
    "gather_timeout",
    "no_host_candidate",
    "ice_timeout",
    "ice_failed",
    "ice_disconnected",
    "connection_closed",
    "invalid_answer",
    "media_failed",
    "flac_init_timeout",
    "invalid_media",
    "unsupported_codec",
)
