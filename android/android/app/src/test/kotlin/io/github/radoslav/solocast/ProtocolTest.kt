package io.github.radoslav.solocast

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolTest {
    @Test
    fun helloAdvertisesOnlyTheSelectedCodec() {
        val hello = Protocol.hello("opus", null)
        assertTrue(hello.contains("\"codecs\":[\"opus\"]"))
        assertTrue(hello.contains("\"features\":[\"nack\",\"fec\"]"))
        assertTrue(hello.contains("\"frameSizes\":[20,10,5]"))
        assertFalse(hello.contains("token"))
        val flac = Protocol.hello("flac", "secret")
        assertTrue(flac.contains("\"codecs\":[\"flac\"]"))
        assertFalse(flac.contains("opus"))
        assertFalse(flac.contains("frameSizes"))
        assertFalse(flac.contains("features"))
        assertTrue(flac.contains("\"token\":\"secret\""))
    }

    @Test
    fun offerAndEosRoundTripFields() {
        val offer = Protocol.offer(
            "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "11111111-2222-3333-4444-555555555555",
            "opus",
            "v=0\r\n",
            "10-120",
        )
        assertTrue(offer.contains("\"codec\":\"opus\""))
        assertTrue(offer.contains("\"profile\":\"10-120\""))
        assertTrue(offer.contains("\"sampleRate\":48000"))
        assertTrue(offer.contains("\\r\\n"))
        val eos = Protocol.eos(
            "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "11111111-2222-3333-4444-555555555555",
            7,
            960,
        )
        assertTrue(eos.contains("\"lastSeq\":7"))
        assertTrue(eos.contains("\"lastTimestamp\":960"))
        val empty = Protocol.eos(
            "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "11111111-2222-3333-4444-555555555555",
            null,
            null,
        )
        assertFalse(empty.contains("lastSeq"))
    }

    @Test
    fun volumeSerializesSequenceAndParsesRevisionAndAck() {
        assertEquals(
            """{"v":1,"type":"volume","level":42,"seq":2}""",
            Protocol.volume(42, 2),
        )
        val ack = Protocol.parse(
            """{"v":1,"type":"volume","level":42,"revision":7,"ack":2}""",
        ) as ServerMessage.Volume
        assertEquals(42, ack.level)
        assertEquals(7L, ack.revision)
        assertEquals(2L, ack.ack)
        val remote = Protocol.parse(
            """{"v":1,"type":"volume","level":50,"revision":8}""",
        ) as ServerMessage.Volume
        assertNull(remote.ack)
    }

    @Test
    fun volumeRejectsInvalidSequenceRevisionAndAck() {
        assertEquals("invalid_message", runCatching { Protocol.volume(40, 0) }.exceptionOrNull().let { (it as ProtocolException).code })
        assertEquals("invalid_message", errorCode("""{"v":1,"type":"volume","level":40}"""))
        assertEquals("invalid_message", errorCode("""{"v":1,"type":"volume","level":40,"revision":-1}"""))
        assertEquals("invalid_message", errorCode("""{"v":1,"type":"volume","level":40,"revision":0,"ack":0}"""))
        assertEquals("invalid_volume", errorCode("""{"v":1,"type":"volume","level":151,"revision":0}"""))
    }

    @Test
    fun ignoresUnknownAndParsesReady() {
        assertTrue(Protocol.parse("{\"type\":\"nope\"}") is ServerMessage.Ignored)
        val ready = Protocol.parse(
            """{"v":1,"type":"ready","capabilities":{"codecs":["opus","flac"],"opus":{"profile":"20-280","features":["nack"]}},"maxMessageBytes":65536}""",
        ) as ServerMessage.Ready
        assertEquals(listOf("opus", "flac"), ready.codecs)
        assertEquals("20-280", ready.profile)
        assertEquals(listOf("nack"), ready.features)
        assertEquals(65536, ready.maxMessageBytes)
    }

    @Test
    fun rejectsMalformedKnownMessage() {
        assertEquals("invalid_message", errorCode("""{"type":"line"}"""))
        assertEquals("invalid_version", errorCode("""{"v":2,"type":"volume","level":1}"""))
        assertEquals("invalid_message", errorCode("""{"v":1,"type":"replaced","sessionId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","offerId":"11111111-2222-3333-4444-555555555555","bySessionId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"}"""))
        assertEquals("invalid_message", errorCode("""{"v":1,"type":"ready","capabilities":{"codecs":["opus"],"features":["nack","fec"],"opus":{"profile":"20-280"}},"maxMessageBytes":65536}"""))
    }

    @Test
    fun snapshotHasNoVersionAndCarriesVolumeWithRevision() {
        val snap = Protocol.parse("""{"type":"snapshot","lines":["a"],"level":40,"revision":0}""") as ServerMessage.Snapshot
        assertEquals(40, snap.level)
        assertEquals(0L, snap.revision)
        val empty = Protocol.parse("""{"type":"snapshot","lines":[]}""") as ServerMessage.Snapshot
        assertNull(empty.level)
        assertNull(empty.revision)
        assertEquals("invalid_message", errorCode("""{"type":"snapshot","lines":[],"level":40}"""))
        assertEquals("invalid_message", errorCode("""{"type":"snapshot","lines":[],"revision":0}"""))
    }

    @Test
    fun lineBufferStripsCrAndAcceptsEof() {
        val buffer = LineBuffer()
        assertEquals(listOf("""{"type":"line","text":"a"}"""), buffer.push("{\"type\":\"line\",\"text\":\"a\"}\r\n".toByteArray()))
        val tail = LineBuffer()
        assertTrue(tail.push("{\"type\":\"ignored\"}".toByteArray()).isEmpty())
        assertEquals(listOf("""{"type":"ignored"}"""), tail.finish())
    }

    @Test
    fun lineBufferRejectsInvalidUtf8AndOversize() {
        val buffer = LineBuffer()
        assertEquals("invalid_message", runCatching { buffer.push(byteArrayOf(0xff.toByte(), 0x0a)) }.exceptionOrNull().let { (it as ProtocolException).code })
        val huge = LineBuffer()
        val bytes = ByteArray(65538) { 'a'.code.toByte() }
        bytes[bytes.size - 1] = 0x0a
        assertEquals("invalid_message", runCatching { huge.push(bytes) }.exceptionOrNull().let { (it as ProtocolException).code })
    }

    @Test
    fun everyProfileRoundTrips() {
        assertEquals(12, OpusProfiles.names().size)
        for (name in OpusProfiles.names()) {
            val profile = OpusProfiles.require(name)
            assertEquals(name.substringBefore("-").toInt(), profile.frameMs)
            assertEquals(profile.frameMs * 48, profile.frameSamples)
            assertEquals(profile.frameMs != 5, profile.fecAllowed)
            val ready = Protocol.parse(
                """{"v":1,"type":"ready","capabilities":{"codecs":["opus"],"opus":{"profile":"$name","features":["nack","fec"]}},"maxMessageBytes":65536}""",
            ) as ServerMessage.Ready
            assertEquals(name, ready.profile)
            val offer = Protocol.offer(
                "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
                "11111111-2222-3333-4444-555555555555",
                "opus",
                "v=0",
                name,
            )
            assertTrue(offer.contains("\"profile\":\"$name\""))
            val answer = Protocol.parse(
                """{"v":1,"type":"answer","sessionId":"aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee","offerId":"11111111-2222-3333-4444-555555555555","codec":"opus","opus":{"profile":"$name"},"sdp":"v=0"}""",
            ) as ServerMessage.Answer
            assertEquals(name, answer.profile)
        }
        val flac = Protocol.offer(
            "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "11111111-2222-3333-4444-555555555555",
            "flac",
            "v=0",
        )
        assertFalse(flac.contains("opus"))
    }

    @Test
    fun labelsDoNotDependOnMessageText() {
        assertEquals("replaced", Protocol.label("replaced"))
        assertEquals("hello timeout", Protocol.label("hello_timeout"))
        assertEquals("unsupported profile", Protocol.label("unsupported_profile"))
        assertEquals("audio permission required", Protocol.label("permission_denied"))
        val err = Protocol.parse(
            """{"v":1,"type":"error","code":"unsupported_profile","fatal":true,"message":"Opus profile is not supported by the client","profile":"10-120"}""",
        ) as ServerMessage.Error
        assertEquals("unsupported_profile", err.code)
        assertEquals("10-120", err.profile)
        assertFalse(err.message.contains("10"))
    }

    private fun errorCode(text: String): String {
        return try {
            Protocol.parse(text)
            "ok"
        } catch (err: ProtocolException) {
            err.code
        }
    }
}
