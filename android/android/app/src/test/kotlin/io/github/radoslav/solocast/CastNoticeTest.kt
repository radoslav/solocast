package io.github.radoslav.solocast

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class CastNoticeTest {
    @Test
    fun stepClampsAndSkipsUnknown() {
        assertNull(CastNotice.step(null, CastNotice.STEP))
        assertNull(CastNotice.step(-1, CastNotice.STEP))
        assertEquals(0, CastNotice.step(0, -CastNotice.STEP))
        assertEquals(0, CastNotice.step(3, -CastNotice.STEP))
        assertEquals(15, CastNotice.step(10, CastNotice.STEP))
        assertEquals(Protocol.MAX_VOLUME, CastNotice.step(Protocol.MAX_VOLUME, CastNotice.STEP))
        assertEquals(145, CastNotice.step(Protocol.MAX_VOLUME, -CastNotice.STEP))
    }

    @Test
    fun statusTextUsesProtocolLabels() {
        assertEquals("connecting", CastNotice.statusText(null))
        assertEquals("connecting", CastNotice.statusText(""))
        assertEquals("casting", CastNotice.statusText("casting"))
        assertEquals("unauthorized", CastNotice.statusText("unauthorized"))
    }
}
