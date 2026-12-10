package io.github.radoslav.solocast

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CastSessionTest {
    private val sessionId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    private val offerId = "11111111-2222-3333-4444-555555555555"

    @Test
    fun timeoutsUseTheProtocolTable() {
        var now = 0L
        val session = CastSession("opus", sessionId, offerId) { now }
        session.ready(listOf("opus"), 65536, "20-280")
        session.armNegotiation()
        now = Protocol.ANSWER_TIMEOUT_MS
        assertEquals("answer_timeout", session.poll())
    }

    @Test
    fun activeTimeoutIsIndependentOfAnswer() {
        var now = 0L
        val session = CastSession("flac", sessionId, offerId) { now }
        session.ready(listOf("flac"), 65536)
        session.armNegotiation()
        session.onServer(ServerMessage.Answer(sessionId, offerId, "flac", "v=0"))
        now = Protocol.ACTIVE_TIMEOUT_MS
        assertEquals("active_timeout", session.poll())
    }

    @Test
    fun nonfatalVolumeDoesNotEndTheCast() {
        val session = CastSession("opus", sessionId, offerId) { 0 }
        session.ready(listOf("opus"), 65536, "20-280")
        session.onServer(ServerMessage.Error(null, null, "invalid_volume", false, "nope"))
        assertNull(session.failure)
        session.onServer(ServerMessage.Error(sessionId, offerId, "media_failed", true, "ignore this text"))
        assertEquals("media_failed", session.failure)
    }

    @Test
    fun replacedMustMatchIds() {
        val session = CastSession("opus", sessionId, offerId) { 0 }
        session.ready(listOf("opus"), 65536, "20-280")
        session.onServer(
            ServerMessage.Replaced(
                "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee",
                offerId,
                null,
                null,
            ),
        )
        assertNull(session.failure)
        session.onServer(ServerMessage.Replaced(sessionId, offerId, null, null))
        assertEquals("replaced", session.failure)
    }

    @Test
    fun finishTimeout() {
        var now = 0L
        val session = CastSession("opus", sessionId, offerId) { now }
        session.ready(listOf("opus"), 65536, "20-280")
        session.armNegotiation()
        session.onServer(ServerMessage.Answer(sessionId, offerId, "opus", "sdp", "20-280"))
        session.onServer(ServerMessage.Active(sessionId, offerId))
        session.markCasting()
        session.armFinish()
        now = Protocol.FINISH_TIMEOUT_MS
        assertEquals("finish_timeout", session.poll())
        assertTrue(session.failure == "finish_timeout")
    }
}
