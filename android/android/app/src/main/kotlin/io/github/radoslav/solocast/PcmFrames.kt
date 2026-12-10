package io.github.radoslav.solocast

class PcmFrames(private val frameBytes: Int = PlaybackCapture.FRAME_BYTES) {
    private var buffer = ByteArray(frameBytes)
    private var size = 0

    fun append(data: ByteArray, length: Int) {
        if (length <= 0) {
            return
        }
        val need = size + length
        if (need > buffer.size) {
            buffer = buffer.copyOf(maxOf(need, buffer.size * 2))
        }
        data.copyInto(buffer, size, 0, length)
        size += length
    }

    fun takeFrames(): List<ByteArray> {
        if (size < frameBytes) {
            return emptyList()
        }
        val count = size / frameBytes
        val frames = ArrayList<ByteArray>(count)
        var offset = 0
        repeat(count) {
            frames.add(buffer.copyOfRange(offset, offset + frameBytes))
            offset += frameBytes
        }
        val tail = size - offset
        if (tail > 0) {
            buffer.copyInto(buffer, 0, offset, size)
        }
        size = tail
        return frames
    }

    fun finish(): ByteArray? {
        if (size == 0) {
            return null
        }
        val frame = ByteArray(frameBytes)
        buffer.copyInto(frame, 0, 0, size)
        size = 0
        return frame
    }
}
