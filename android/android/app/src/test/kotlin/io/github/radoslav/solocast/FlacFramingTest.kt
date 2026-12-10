package io.github.radoslav.solocast

import org.junit.Assert.assertEquals
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder

class FlacFramingTest {
    @Test
    fun encodesInitAudioAndEnd() {
        val init = FlacFraming.init(byteArrayOf(0x66, 0x4c, 0x61, 0x43))
        assertEquals(28, init.size)
        assertEquals(0x53, init[0].toInt())
        assertEquals(1, init[4].toInt())
        val audio = FlacFraming.audio(0, 960, byteArrayOf(1, 2, 3))
        assertEquals(2, audio[4].toInt())
        assertEquals(960, ByteBuffer.wrap(audio).order(ByteOrder.LITTLE_ENDIAN).getInt(16))
        val end = FlacFraming.end(960)
        assertEquals(3, end[4].toInt())
        assertEquals(24, end.size)
    }

    @Test
    fun rejectsOneSidedReplacementIdsAtParse() {
        val code = try {
            Protocol.parse(
                """{"v":1,"type":"replaced","sessionId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","offerId":"11111111-2222-3333-4444-555555555555","byOfferId":"22222222-2222-3333-4444-555555555555"}""",
            )
            "ok"
        } catch (err: ProtocolException) {
            err.code
        }
        assertEquals("invalid_message", code)
    }
}
