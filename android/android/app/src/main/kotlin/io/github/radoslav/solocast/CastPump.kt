package io.github.radoslav.solocast

import android.media.AudioRecord
import android.os.Process
import java.util.concurrent.atomic.AtomicReference

internal fun pumpOpus(
    record: AudioRecord,
    peer: Long,
    encoder: Long,
    signal: SignalClient,
    ended: AtomicReference<String?>,
    frameBytes: Int,
) {
    Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO)
    val scratch = ByteArray(frameBytes)
    val pcm = PcmFrames(frameBytes)
    var sent = false
    while (ended.get() == null && CastService.stopMode.get() == CastService.NONE) {
        val read = record.read(scratch, 0, scratch.size, AudioRecord.READ_NON_BLOCKING)
        if (read < 0 && read != AudioRecord.ERROR_INVALID_OPERATION) {
            throw ProtocolException("invalid_media")
        }
        if (read > 0 && read % 4 != 0) {
            throw ProtocolException("invalid_media")
        }
        if (read > 0) {
            pcm.append(scratch, read)
            for (frame in pcm.takeFrames()) {
                sendOpusFrame(peer, encoder, frame)
                sent = true
            }
        } else {
            Thread.sleep(1)
        }
    }
    if (CastService.stopMode.get() == CastService.CLEAN && ended.get() == null) {
        pcm.finish()?.let { tail ->
            sendOpusFrame(peer, encoder, tail)
            sent = true
        }
        CastService.sentFrames.set(sent)
        return
    }
    CastService.sentFrames.set(sent)
    signal.close()
}

private fun sendOpusFrame(peer: Long, encoder: Long, frame: ByteArray) {
    val packet = NativeMedia.encode(encoder, frame) ?: throw ProtocolException("media_failed")
    val seq = NativeMedia.sendOpus(peer, packet)
    if (seq < 0) {
        throw ProtocolException("media_failed")
    }
    CastService.lastSeq.set(seq)
    CastService.lastStamp.set(NativeMedia.lastTimestamp(peer))
}

internal fun pumpFlac(
    record: AudioRecord,
    peer: Long,
    encoder: MediaEncoder,
    ended: AtomicReference<String?>,
) {
    sendFlac(peer, FlacFraming.init(encoder.flacInit()), ended, false)
    val frame = ByteArray(PlaybackCapture.FRAME_BYTES)
    while (ended.get() == null && CastService.stopMode.get() == CastService.NONE) {
        val read = record.read(frame, 0, frame.size)
        if (read < 0) {
            throw ProtocolException("invalid_media")
        }
        if (read == 0) {
            continue
        }
        if (read % 4 != 0) {
            throw ProtocolException("invalid_media")
        }
        val pcm = if (read == frame.size) frame else frame.copyOf(read)
        for (block in encoder.encodeFlac(pcm)) {
            sendFlac(peer, FlacFraming.audio(block.sampleIndex, block.sampleCount, block.payload), ended, false)
        }
    }
    CastService.flacIndex.set(encoder.sampleIndex)
}

internal fun finish(
    codec: String,
    peer: Long,
    encoder: MediaEncoder?,
    session: CastSession,
    signal: SignalClient,
    ended: AtomicReference<String?>,
    waitUntil: (AtomicReference<String?>, Long, () -> Boolean) -> Boolean,
) {
    session.armFinish()
    if (codec == "opus") {
        if (CastService.sentFrames.get()) {
            Thread.sleep(Protocol.EOS_WAIT_MS)
        }
        val seq = if (CastService.sentFrames.get()) CastService.lastSeq.get() else null
        val stamp = if (CastService.sentFrames.get()) CastService.lastStamp.get().takeIf { it >= 0 } else null
        signal.write(Protocol.eos(session.sessionId, session.offerId, seq, stamp))
    } else {
        val flac = encoder ?: throw ProtocolException("media_failed")
        for (block in flac.finishFlac()) {
            sendFlac(peer, FlacFraming.audio(block.sampleIndex, block.sampleCount, block.payload), ended, true)
        }
        sendFlac(peer, FlacFraming.end(flac.sampleIndex), ended, true)
    }
    if (!waitUntil(ended, Protocol.FINISH_TIMEOUT_MS) { session.finished || session.failure != null || ended.get() != null }) {
        throw ProtocolException(session.poll() ?: "finish_timeout")
    }
    if (!session.finished) {
        throw ProtocolException(session.failure ?: "finish_timeout")
    }
    if (ended.get() == null) {
        ended.compareAndSet(null, "finished")
    }
}

private fun sendFlac(peer: Long, message: ByteArray, ended: AtomicReference<String?>, finishing: Boolean) {
    val started = System.nanoTime()
    while (NativeMedia.bufferedAmount(peer) > Protocol.HIGH_WATER) {
        if (ended.get() != null || CastService.stopMode.get() == CastService.ABORT) {
            throw ProtocolException(ended.get() ?: "connection_closed")
        }
        if (CastService.stopMode.get() == CastService.CLEAN) {
            break
        }
        if (System.nanoTime() - started > Protocol.CONGESTION_MS * 1_000_000L) {
            throw ProtocolException("congestion")
        }
        Thread.sleep(20)
    }
    NativeMedia.sendFlac(peer, message)
}
