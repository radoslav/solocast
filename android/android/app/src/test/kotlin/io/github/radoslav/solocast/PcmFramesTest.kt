package io.github.radoslav.solocast

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PcmFramesTest {
    @Test
    fun partialInputYieldsNoFrame() {
        val pcm = PcmFrames(8)
        pcm.append(byteArrayOf(1, 2, 3, 4), 4)
        assertEquals(0, pcm.takeFrames().size)
    }

    @Test
    fun twoAndAHalfFramesLeaveTail() {
        val pcm = PcmFrames(8)
        val input = ByteArray(20) { it.toByte() }
        pcm.append(input, 6)
        pcm.append(input.copyOfRange(6, input.size), input.size - 6)
        val frames = pcm.takeFrames()
        assertEquals(2, frames.size)
        assertArrayEquals(input.copyOfRange(0, 8), frames[0])
        assertArrayEquals(input.copyOfRange(8, 16), frames[1])
        val tail = pcm.finish()
        assertEquals(8, tail?.size)
        assertArrayEquals(byteArrayOf(16, 17, 18, 19, 0, 0, 0, 0), tail)
    }

    @Test
    fun finishOnEmptyYieldsNothing() {
        val pcm = PcmFrames(8)
        assertNull(pcm.finish())
        pcm.append(ByteArray(16) { 1 }, 16)
        pcm.takeFrames()
        assertNull(pcm.finish())
    }
}

class PlaybackCaptureBufferTest {
    @Test
    fun opusUsesTwoFramesUnlessPlatformMinIsLarger() {
        assertEquals(PlaybackCapture.FRAME_BYTES * 2, PlaybackCapture.bufferBytes("opus", -1))
        assertEquals(PlaybackCapture.FRAME_BYTES * 2, PlaybackCapture.bufferBytes("opus", PlaybackCapture.FRAME_BYTES))
        assertEquals(20_000, PlaybackCapture.bufferBytes("opus", 20_000))
    }

    @Test
    fun flacKeepsEightFrameFloor() {
        assertEquals(PlaybackCapture.FRAME_BYTES * 8, PlaybackCapture.bufferBytes("flac", -1))
        assertEquals(PlaybackCapture.FRAME_BYTES * 8, PlaybackCapture.bufferBytes("flac", PlaybackCapture.FRAME_BYTES * 2))
        assertEquals(40_000, PlaybackCapture.bufferBytes("flac", 40_000))
    }
}
