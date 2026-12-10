package io.github.radoslav.solocast

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SdpTest {
    @Test
    fun acceptsOpusOfferWithLiteralHostAndNack() {
        val profile = Sdp.validateOffer("opus", opusOffer, "20-280")
        assertEquals(111, profile.payloadType)
        assertTrue(profile.nack)
        assertTrue(profile.fec)
    }

    @Test
    fun rejectsMdnsOnlyOffer() {
        val code = try {
            Sdp.validateOffer("opus", opusOffer.replace("192.168.1.5", "host.local"), "20-280")
            "ok"
        } catch (err: ProtocolException) {
            err.code
        }
        assertEquals("no_host_candidate", code)
    }

    @Test
    fun rejectsAnswerThatAddsNack() {
        val offer = Sdp.validateOffer("opus", opusOffer.replace("a=rtcp-fb:111 nack\n", ""), "20-280")
        val code = try {
            Sdp.validateAnswer("opus", offer, opusOffer.replace("a=sendonly", "a=recvonly"))
            "ok"
        } catch (err: ProtocolException) {
            err.code
        }
        assertEquals("invalid_answer", code)
    }

    @Test
    fun rewritesFiveMsOfferWithoutNack() {
        val rewritten = Sdp.applyOpus(opusOffer, "5-40")
        assertTrue(rewritten.contains("a=ptime:5"))
        assertTrue(rewritten.contains("useinbandfec=0"))
        assertFalse(rewritten.contains("nack"))
        val profile = Sdp.validateOffer("opus", rewritten, "5-40")
        assertEquals(false, profile.nack)
        assertEquals(false, profile.fec)
    }

    private val opusOffer = """
        v=0
        o=- 0 0 IN IP4 127.0.0.1
        s=-
        t=0 0
        a=ice-ufrag:ufrag
        a=ice-pwd:passwordpassword
        a=fingerprint:sha-256 AA:BB
        m=audio 9 UDP/TLS/RTP/SAVPF 111
        a=sendonly
        a=rtcp-mux
        a=rtpmap:111 opus/48000/2
        a=fmtp:111 minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1
        a=ptime:20
        a=rtcp-fb:111 nack
        a=candidate:1 1 udp 2122260223 192.168.1.5 9 typ host
    """.trimIndent() + "\n"
}
