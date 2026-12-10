package io.github.radoslav.solocast

import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecList
import android.media.MediaFormat
import android.util.Log
import java.nio.ByteBuffer

class MediaEncoder private constructor(
    private val codec: MediaCodec,
    val name: String,
    private val flac: Boolean,
) : AutoCloseable {
    var sampleIndex: Long = 0
        private set
    private var presentationUs = 0L
    private var closed = false
    private val info = MediaCodec.BufferInfo()

    fun flacInit(): ByteArray {
        val raw = codecConfig() ?: throw ProtocolException("flac_init_timeout")
        Log.i("SoloCast", "flac csd ${raw.size} ${raw.take(12).joinToString(" ") { "%02x".format(it) }}")
        val init = nativeHeader(raw)
        validateStreamInfo(init)
        return init
    }

    fun encodeOpus(pcm: ByteArray): ByteArray? {
        queue(pcm, 0)
        return drain().firstOrNull { !it.config }?.bytes
    }

    fun encodeFlac(pcm: ByteArray): List<FlacFramingBlock> = frames(pcm, end = false)

    fun finishFlac(): List<FlacFramingBlock> = frames(ByteArray(0), end = true)

    override fun close() {
        if (closed) {
            return
        }
        closed = true
        try {
            codec.stop()
        } catch (_: Exception) {
        }
        codec.release()
    }

    private fun frames(pcm: ByteArray, end: Boolean): List<FlacFramingBlock> {
        if (pcm.isNotEmpty()) {
            queue(pcm, 0)
        }
        if (end) {
            queue(ByteArray(0), MediaCodec.BUFFER_FLAG_END_OF_STREAM)
        }
        val blocks = ArrayList<FlacFramingBlock>()
        for (out in drain()) {
            if (out.config || out.bytes.isEmpty()) {
                continue
            }
            if (out.bytes.size >= 4 && out.bytes[0] == 'O'.code.toByte() && out.bytes[1] == 'g'.code.toByte()) {
                throw ProtocolException("invalid_media")
            }
            for (frame in splitFlac(out.bytes, end)) {
                if (frame.sampleCount !in 1..FlacFraming.MAX_BLOCK_SAMPLES) {
                    Log.i(
                        "SoloCast",
                        "flac block ${frame.sampleCount} ${frame.payload.take(6).joinToString(" ") { "%02x".format(it) }}",
                    )
                    if (end) {
                        continue
                    }
                    throw ProtocolException("invalid_media")
                }
                blocks.add(FlacFramingBlock(sampleIndex, frame.sampleCount, frame.payload))
                sampleIndex += frame.sampleCount
            }
        }
        return blocks
    }

    private fun queue(pcm: ByteArray, flags: Int) {
        val index = codec.dequeueInputBuffer(TIMEOUT_US)
        if (index < 0) {
            throw ProtocolException(if (flac) "flac_init_timeout" else "media_failed")
        }
        val input = codec.getInputBuffer(index) ?: throw ProtocolException("media_failed")
        input.clear()
        if (pcm.isNotEmpty()) {
            input.put(pcm)
        }
        codec.queueInputBuffer(index, 0, pcm.size, presentationUs, flags)
        if (pcm.isNotEmpty()) {
            presentationUs += pcm.size / 4 * 1_000_000L / Protocol.PCM_RATE
        }
    }

    private fun drain(): List<Encoded> {
        val out = ArrayList<Encoded>()
        while (true) {
            val index = codec.dequeueOutputBuffer(info, TIMEOUT_US)
            when {
                index == MediaCodec.INFO_TRY_AGAIN_LATER -> return out
                index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> Unit
                index >= 0 -> {
                    val buffer = codec.getOutputBuffer(index)
                    val bytes = if (buffer == null || info.size <= 0) {
                        ByteArray(0)
                    } else {
                        ByteArray(info.size).also {
                            buffer.position(info.offset)
                            buffer.get(it)
                        }
                    }
                    val config = info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0
                    val eos = info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM != 0
                    codec.releaseOutputBuffer(index, false)
                    if (bytes.isNotEmpty()) {
                        out.add(Encoded(bytes, config))
                    }
                    if (eos) {
                        return out
                    }
                }
            }
        }
    }

    private fun codecConfig(): ByteArray? {
        val format = codec.outputFormat
        val csd = format.getByteBuffer("csd-0")?.copyBytes()
        if (csd != null && csd.isNotEmpty()) {
            return csd
        }
        return drain().firstOrNull { it.config }?.bytes
    }

    private data class Encoded(val bytes: ByteArray, val config: Boolean)

    companion object {
        private const val TIMEOUT_US = 8_000L

        fun opus(): MediaEncoder = open("audio/opus", flac = false)

        fun flac(): MediaEncoder = open("audio/flac", flac = true)

        private fun open(mime: String, flac: Boolean): MediaEncoder {
            val info = find(mime) ?: throw ProtocolException(if (flac) "flac_init_timeout" else "media_failed")
            val format = MediaFormat.createAudioFormat(mime, Protocol.PCM_RATE, Protocol.PCM_CHANNELS)
            format.setInteger(MediaFormat.KEY_BIT_RATE, 128000)
            format.setInteger(MediaFormat.KEY_PCM_ENCODING, android.media.AudioFormat.ENCODING_PCM_16BIT)
            format.setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, if (flac) 4096 * 4 else 3840)
            if (flac) {
                format.setInteger(MediaFormat.KEY_FLAC_COMPRESSION_LEVEL, 5)
            }
            val codec = MediaCodec.createByCodecName(info.name)
            try {
                codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
                codec.start()
            } catch (err: Exception) {
                codec.release()
                throw ProtocolException(if (flac) "flac_init_timeout" else "media_failed")
            }
            Log.i("SoloCast", "encoder ${info.name} $mime")
            return MediaEncoder(codec, info.name, flac)
        }

        private fun find(mime: String): MediaCodecInfo? {
            val list = MediaCodecList(MediaCodecList.REGULAR_CODECS)
            return list.codecInfos.firstOrNull { info ->
                info.isEncoder && info.supportedTypes.any { it.equals(mime, ignoreCase = true) } && stereo48k(info, mime)
            }
        }

        private fun stereo48k(info: MediaCodecInfo, mime: String): Boolean {
            val audio = info.getCapabilitiesForType(mime).audioCapabilities ?: return false
            val channels = audio.maxInputChannelCount
            return audio.isSampleRateSupported(Protocol.PCM_RATE) && (channels >= 2 || channels <= 0)
        }
    }
}

data class FlacFramingBlock(val sampleIndex: Long, val sampleCount: Int, val payload: ByteArray)

private fun ByteBuffer.copyBytes(): ByteArray {
    val out = ByteArray(remaining())
    get(out)
    return out
}

private fun nativeHeader(raw: ByteArray): ByteArray {
    if (raw.size >= 4 && raw[0] == 0x66.toByte() && raw[1] == 0x4c.toByte()) {
        return raw
    }
    val body = when {
        raw.size == 34 -> raw
        raw.size >= 38 && raw[0].toInt() and 0x7f == 0 -> raw.copyOfRange(4, 38)
        else -> raw
    }
    if (body.size != 34) {
        return raw
    }
    return byteArrayOf(0x66, 0x4c, 0x61, 0x43, 0x80.toByte(), 0, 0, 34) + body
}

private fun validateStreamInfo(init: ByteArray) {
    val at = init.indexOfStreamInfo()
    if (at < 0 || at + 34 > init.size) {
        throw ProtocolException("flac_init_timeout")
    }
    val rate = ((init[at + 10].toInt() and 0xff) shl 12) or
        ((init[at + 11].toInt() and 0xff) shl 4) or
        ((init[at + 12].toInt() and 0xf0) shr 4)
    val channels = ((init[at + 12].toInt() and 0x0e) shr 1) + 1
    val bits = (((init[at + 12].toInt() and 0x01) shl 4) or ((init[at + 13].toInt() and 0xf0) shr 4)) + 1
    if (rate != Protocol.PCM_RATE || channels != Protocol.PCM_CHANNELS || bits != Protocol.PCM_BITS) {
        throw ProtocolException("flac_init_timeout")
    }
}

private fun ByteArray.indexOfStreamInfo(): Int {
    if (size >= 42 && this[0] == 0x66.toByte() && this[4].toInt() and 0x7f == 0) {
        return 8
    }
    if (size >= 38 && this[0].toInt() and 0x7f == 0) {
        return 4
    }
    if (size >= 34) {
        return 0
    }
    return -1
}

private data class FlacFrame(val sampleCount: Int, val payload: ByteArray)

private fun splitFlac(bytes: ByteArray, end: Boolean): List<FlacFrame> {
    if (bytes.size < 6 || bytes[0] != 0xff.toByte() || bytes[1].toInt() and 0xfe != 0xf8) {
        if (end) {
            Log.i("SoloCast", "flac trailer ${bytes.size} ${bytes.take(8).joinToString(" ") { "%02x".format(it) }}")
            return emptyList()
        }
        throw ProtocolException("invalid_media")
    }
    return listOf(FlacFrame(blockSamples(bytes), bytes))
}

private fun blockSamples(frame: ByteArray): Int {
    val code = (frame[2].toInt() and 0xf0) shr 4
    return when (code) {
        1 -> 192
        in 2..5 -> 576 shl (code - 2)
        6, 7 -> extraBlock(frame, code)
        in 8..15 -> 256 shl (code - 8)
        else -> throw ProtocolException("invalid_media")
    }
}

private fun extraBlock(frame: ByteArray, code: Int): Int {
    var at = 4
    val lead = frame[at].toInt() and 0xff
    at += utf8Length(lead)
    val stored = if (code == 6) {
        frame[at].toInt() and 0xff
    } else {
        ((frame[at].toInt() and 0xff) shl 8) or (frame[at + 1].toInt() and 0xff)
    }
    return stored + 1
}

private fun utf8Length(lead: Int): Int = when {
    lead and 0x80 == 0 -> 1
    lead and 0xE0 == 0xC0 -> 2
    lead and 0xF0 == 0xE0 -> 3
    lead and 0xF8 == 0xF0 -> 4
    lead and 0xFC == 0xF8 -> 5
    lead and 0xFE == 0xFC -> 6
    else -> 1
}
