package io.github.radoslav.solocast

import java.nio.ByteBuffer
import java.nio.ByteOrder

object FlacFraming {
    const val HEADER_BYTES = 24
    const val MAX_MESSAGE_BYTES = 65536
    const val MAX_BLOCK_SAMPLES = 4096
    private val MAGIC = byteArrayOf(0x53, 0x43, 0x46, 0x31)

    fun init(payload: ByteArray): ByteArray = frame(1, 0L, 0, payload)

    fun audio(sampleIndex: Long, sampleCount: Int, payload: ByteArray): ByteArray {
        if (sampleCount !in 1..MAX_BLOCK_SAMPLES || payload.isEmpty()) {
            throw ProtocolException("invalid_media")
        }
        return frame(2, sampleIndex, sampleCount, payload)
    }

    fun end(sampleIndex: Long): ByteArray = frame(3, sampleIndex, 0, ByteArray(0))

    private fun frame(type: Int, sampleIndex: Long, sampleCount: Int, payload: ByteArray): ByteArray {
        if (sampleIndex < 0) {
            throw ProtocolException("invalid_media")
        }
        if (HEADER_BYTES + payload.size > MAX_MESSAGE_BYTES) {
            throw ProtocolException("invalid_media")
        }
        if (type == 1 && (sampleIndex != 0L || sampleCount != 0 || payload.isEmpty())) {
            throw ProtocolException("invalid_media")
        }
        if (type == 3 && (sampleCount != 0 || payload.isNotEmpty())) {
            throw ProtocolException("invalid_media")
        }
        val bytes = ByteArray(HEADER_BYTES + payload.size)
        MAGIC.copyInto(bytes)
        val view = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        view.put(4, type.toByte())
        view.put(5, 0)
        view.putShort(6, 0)
        view.putLong(8, sampleIndex)
        view.putInt(16, sampleCount)
        view.putInt(20, payload.size)
        payload.copyInto(bytes, HEADER_BYTES)
        return bytes
    }
}
