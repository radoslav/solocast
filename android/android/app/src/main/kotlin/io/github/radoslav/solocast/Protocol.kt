package io.github.radoslav.solocast

import java.io.ByteArrayOutputStream
import java.nio.charset.CharacterCodingException
import java.nio.charset.CharsetDecoder
import java.nio.charset.CodingErrorAction
import java.nio.charset.StandardCharsets
import java.util.UUID

class ProtocolException(val code: String) : Exception(code)

sealed class ServerMessage {
    data class Ready(
        val codecs: List<String>,
        val features: List<String>,
        val maxMessageBytes: Int,
        val profile: String? = null,
    ) : ServerMessage()
    data class Answer(
        val sessionId: String,
        val offerId: String,
        val codec: String,
        val sdp: String,
        val profile: String? = null,
    ) : ServerMessage()
    data class Active(val sessionId: String, val offerId: String) : ServerMessage()
    data class Replaced(
        val sessionId: String,
        val offerId: String,
        val bySessionId: String?,
        val byOfferId: String?,
    ) : ServerMessage()
    data class Finished(val sessionId: String, val offerId: String) : ServerMessage()
    data class Error(
        val sessionId: String?,
        val offerId: String?,
        val code: String,
        val fatal: Boolean,
        val message: String,
        val profile: String? = null,
    ) : ServerMessage()
    data class Volume(val level: Int, val revision: Long, val ack: Long? = null) : ServerMessage()
    data class Snapshot(val lines: List<String>, val level: Int?, val revision: Long?) : ServerMessage()
    data class Line(val text: String) : ServerMessage()
    data object Ignored : ServerMessage()
}

object Protocol {
    const val MAX_MESSAGE_BYTES = 65536
    const val HELLO_TIMEOUT_MS = 5_000L
    const val CONNECT_TIMEOUT_MS = 5_000L
    const val GATHER_TIMEOUT_MS = 5_000L
    const val ANSWER_TIMEOUT_MS = 10_000L
    const val ACTIVE_TIMEOUT_MS = 10_000L
    const val ICE_TIMEOUT_MS = 10_000L
    const val FINISH_TIMEOUT_MS = 10_000L
    const val FLAC_INIT_TIMEOUT_MS = 10_000L
    const val DATACHANNEL_TIMEOUT_MS = 10_000L
    const val CONGESTION_MS = 2_000L
    const val EOS_WAIT_MS = 200L
    const val WRITE_TIMEOUT_MS = 5_000L
    const val HIGH_WATER = 1_048_576
    const val LOW_WATER = 262_144
    const val MAX_VOLUME = 150
    const val MAX_ERROR_TEXT = 512
    const val MAX_SEQ = 65535
    const val MAX_TIMESTAMP = 4294967295L
    const val PCM_RATE = 48000
    const val PCM_CHANNELS = 2
    const val PCM_BITS = 16

    private val UUID_RE = Regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", RegexOption.IGNORE_CASE)
    private val KNOWN = setOf(
        "snapshot", "line", "hello", "ready", "volume", "error", "offer", "answer",
        "active", "finished", "replaced", "eos",
    )
    private val LABELS = mapOf(
        "connect_timeout" to "connect timeout",
        "hello_timeout" to "hello timeout",
        "gather_timeout" to "gather timeout",
        "no_host_candidate" to "no host candidate",
        "answer_timeout" to "answer timeout",
        "ice_timeout" to "ice timeout",
        "active_timeout" to "active timeout",
        "flac_init_timeout" to "flac init timeout",
        "datachannel_timeout" to "datachannel timeout",
        "congestion" to "congestion",
        "finish_timeout" to "finish timeout",
        "write_timeout" to "write timeout",
        "invalid_message" to "invalid message",
        "invalid_offer" to "invalid offer",
        "invalid_answer" to "invalid answer",
        "invalid_version" to "invalid version",
        "invalid_state" to "invalid state",
        "unsupported_codec" to "unsupported codec",
        "unsupported_profile" to "unsupported profile",
        "unsupported_format" to "unsupported format",
        "negotiation_failed" to "negotiation failed",
        "media_failed" to "media failed",
        "permission_denied" to "audio permission required",
        "invalid_media" to "invalid media",
        "playback_failed" to "playback failed",
        "rtp_timeout" to "rtp timeout",
        "ice_disconnected" to "ice disconnected",
        "ice_failed" to "ice failed",
        "cast_unavailable" to "cast unavailable",
        "invalid_volume" to "invalid volume",
        "volume_unavailable" to "volume unavailable",
        "unauthorized" to "unauthorized",
        "method_not_allowed" to "method not allowed",
        "replaced" to "replaced",
        "connection_closed" to "connection closed",
        "finished" to "finished",
    )

    fun newId(): String = UUID.randomUUID().toString()

    fun label(code: String): String = LABELS[code] ?: code

    fun isCodec(value: String): Boolean = value == "opus" || value == "flac"

    fun hello(codec: String, token: String?): String {
        if (!isCodec(codec)) {
            throw ProtocolException("unsupported_codec")
        }
        val features = if (codec == "opus") listOf("nack", "fec") else emptyList()
        val caps = linkedMapOf<String, Json>(
            "codecs" to Json.Arr(listOf(Json.Str(codec))),
        )
        if (codec == "opus") {
            caps["opus"] = Json.Obj(
                linkedMapOf(
                    "frameSizes" to Json.Arr(OpusProfiles.frameSizes.map { Json.Num(it.toLong()) }),
                    "features" to Json.Arr(features.map { Json.Str(it) }),
                ),
            )
        }
        val body = linkedMapOf<String, Json>(
            "v" to Json.Num(1),
            "type" to Json.Str("hello"),
            "capabilities" to Json.Obj(caps),
        )
        if (!token.isNullOrEmpty()) {
            if (utf8Length(token) > 256) {
                throw ProtocolException("invalid_message")
            }
            body["token"] = Json.Str(token)
        }
        return encode(Json.Obj(body))
    }

    fun offer(sessionId: String, offerId: String, codec: String, sdp: String, profile: String? = null): String {
        requireUuid(sessionId)
        requireUuid(offerId)
        if (!isCodec(codec) || sdp.isEmpty()) {
            throw ProtocolException("invalid_offer")
        }
        if (codec == "opus" && OpusProfiles.lookup(profile) == null) {
            throw ProtocolException("invalid_offer")
        }
        if (codec != "opus" && profile != null) {
            throw ProtocolException("invalid_offer")
        }
        val body = linkedMapOf<String, Json>(
            "v" to Json.Num(1),
            "type" to Json.Str("offer"),
            "sessionId" to Json.Str(sessionId),
            "offerId" to Json.Str(offerId),
            "codec" to Json.Str(codec),
            "format" to Json.Obj(
                linkedMapOf(
                    "sampleRate" to Json.Num(PCM_RATE.toLong()),
                    "channels" to Json.Num(PCM_CHANNELS.toLong()),
                    "bitsPerSample" to Json.Num(PCM_BITS.toLong()),
                ),
            ),
        )
        if (codec == "opus") {
            body["opus"] = Json.Obj(linkedMapOf("profile" to Json.Str(profile!!)))
        }
        body["sdp"] = Json.Str(sdp)
        return encode(Json.Obj(body))
    }

    fun eos(sessionId: String, offerId: String, lastSeq: Int?, lastTimestamp: Long?): String {
        requireUuid(sessionId)
        requireUuid(offerId)
        if ((lastSeq == null) != (lastTimestamp == null)) {
            throw ProtocolException("invalid_message")
        }
        if (lastSeq != null && (lastSeq !in 0..MAX_SEQ || lastTimestamp!! !in 0..MAX_TIMESTAMP)) {
            throw ProtocolException("invalid_message")
        }
        val body = linkedMapOf<String, Json>(
            "v" to Json.Num(1),
            "type" to Json.Str("eos"),
            "sessionId" to Json.Str(sessionId),
            "offerId" to Json.Str(offerId),
        )
        if (lastSeq != null && lastTimestamp != null) {
            body["lastSeq"] = Json.Num(lastSeq.toLong())
            body["lastTimestamp"] = Json.Num(lastTimestamp)
        }
        return encode(Json.Obj(body))
    }

    fun volume(level: Int, seq: Long): String {
        if (level !in 0..MAX_VOLUME) {
            throw ProtocolException("invalid_volume")
        }
        if (seq <= 0) {
            throw ProtocolException("invalid_message")
        }
        return encode(
            Json.Obj(
                linkedMapOf(
                    "v" to Json.Num(1),
                    "type" to Json.Str("volume"),
                    "level" to Json.Num(level.toLong()),
                    "seq" to Json.Num(seq),
                ),
            ),
        )
    }

    fun parse(text: String): ServerMessage {
        val value = try {
            Json.parse(text)
        } catch (_: ProtocolException) {
            throw ProtocolException("invalid_message")
        }
        val obj = value as? Json.Obj ?: throw ProtocolException("invalid_message")
        val type = (obj.map["type"] as? Json.Str)?.text ?: throw ProtocolException("invalid_message")
        if (type !in KNOWN) {
            return ServerMessage.Ignored
        }
        return when (type) {
            "snapshot" -> readSnapshot(obj)
            "line" -> {
                val textValue = (obj.map["text"] as? Json.Str)?.text ?: throw ProtocolException("invalid_message")
                ServerMessage.Line(textValue)
            }
            else -> {
                if ((obj.map["v"] as? Json.Num)?.long != 1L) {
                    throw ProtocolException("invalid_version")
                }
                when (type) {
                    "ready" -> readReady(obj)
                    "volume" -> {
                        val level = intField(obj, "level")
                        if (level !in 0..MAX_VOLUME) {
                            throw ProtocolException("invalid_volume")
                        }
                        val revision = longField(obj, "revision")
                        val ack = obj.map["ack"]?.let { (it as? Json.Num)?.long }
                        if (revision < 0 || (obj.map["ack"] != null && (ack == null || ack <= 0))) {
                            throw ProtocolException("invalid_message")
                        }
                        ServerMessage.Volume(level, revision, ack)
                    }
                    "error" -> readError(obj)
                    "answer" -> readAnswer(obj)
                    "active" -> {
                        val id = requiredId(obj)
                        ServerMessage.Active(id.first, id.second)
                    }
                    "finished" -> {
                        val id = requiredId(obj)
                        ServerMessage.Finished(id.first, id.second)
                    }
                    "replaced" -> readReplaced(obj)
                    else -> throw ProtocolException("invalid_message")
                }
            }
        }
    }

    fun encode(value: Json): String {
        val text = Json.stringify(value)
        if (utf8Length(text) > MAX_MESSAGE_BYTES) {
            throw ProtocolException("invalid_message")
        }
        return text
    }

    fun utf8Length(text: String): Int = text.toByteArray(StandardCharsets.UTF_8).size

    private fun readReady(obj: Json.Obj): ServerMessage.Ready {
        val caps = obj.map["capabilities"] as? Json.Obj ?: throw ProtocolException("invalid_message")
        val codecs = strings(caps, "codecs")
        val opus = caps.map["opus"] as? Json.Obj
        val features = if (opus == null) emptyList() else strings(opus, "features")
        val limit = intField(obj, "maxMessageBytes")
        if (limit != MAX_MESSAGE_BYTES) {
            throw ProtocolException("invalid_message")
        }
        val profile = readReadyProfile(caps, codecs)
        return ServerMessage.Ready(codecs, features, limit, profile)
    }

    private fun readReadyProfile(caps: Json.Obj, codecs: List<String>): String? {
        val opus = caps.map["opus"] as? Json.Obj
        if ("opus" !in codecs) {
            return null
        }
        val profile = (opus?.map?.get("profile") as? Json.Str)?.text
        if (OpusProfiles.lookup(profile) == null) {
            throw ProtocolException("invalid_message")
        }
        return profile
    }

    private fun readError(obj: Json.Obj): ServerMessage.Error {
        val code = (obj.map["code"] as? Json.Str)?.text
        val message = (obj.map["message"] as? Json.Str)?.text
        val fatal = (obj.map["fatal"] as? Json.Bool)?.value
        if (code.isNullOrEmpty() || message == null || fatal == null) {
            throw ProtocolException("invalid_message")
        }
        val id = optionalId(obj)
        val profile = optionalProfile(obj)
        return ServerMessage.Error(id?.first, id?.second, code, fatal, message, profile)
    }

    private fun optionalProfile(obj: Json.Obj): String? {
        val raw = obj.map["profile"] ?: return null
        val profile = (raw as? Json.Str)?.text
        if (OpusProfiles.lookup(profile) == null) {
            throw ProtocolException("invalid_message")
        }
        return profile
    }

    private fun readAnswer(obj: Json.Obj): ServerMessage.Answer {
        val id = requiredId(obj)
        val codec = (obj.map["codec"] as? Json.Str)?.text
        val sdp = (obj.map["sdp"] as? Json.Str)?.text
        if (codec == null || !isCodec(codec) || sdp.isNullOrEmpty()) {
            throw ProtocolException("invalid_message")
        }
        val profile = readSelection(obj, codec, "invalid_answer")
        return ServerMessage.Answer(id.first, id.second, codec, sdp, profile)
    }

    private fun readSelection(obj: Json.Obj, codec: String, code: String): String? {
        val raw = obj.map["opus"]
        if (codec != "opus") {
            if (raw != null) {
                throw ProtocolException(code)
            }
            return null
        }
        val record = raw as? Json.Obj
        val profile = (record?.map?.get("profile") as? Json.Str)?.text
        if (profile.isNullOrEmpty()) {
            throw ProtocolException(code)
        }
        if (OpusProfiles.lookup(profile) == null) {
            throw ProtocolException(if (code == "invalid_offer") "unsupported_profile" else code)
        }
        return profile
    }

    private fun readReplaced(obj: Json.Obj): ServerMessage.Replaced {
        val id = requiredId(obj)
        val bySession = obj.map["bySessionId"]
        val byOffer = obj.map["byOfferId"]
        if (bySession == null && byOffer == null) {
            return ServerMessage.Replaced(id.first, id.second, null, null)
        }
        val session = (bySession as? Json.Str)?.text
        val offer = (byOffer as? Json.Str)?.text
        if (session == null || offer == null || !isUuid(session) || !isUuid(offer)) {
            throw ProtocolException("invalid_message")
        }
        return ServerMessage.Replaced(id.first, id.second, session, offer)
    }

    private fun readSnapshot(obj: Json.Obj): ServerMessage.Snapshot {
        val lines = obj.map["lines"] as? Json.Arr ?: throw ProtocolException("invalid_message")
        val texts = lines.items.map {
            (it as? Json.Str)?.text ?: throw ProtocolException("invalid_message")
        }
        val level = obj.map["level"]
        val revision = obj.map["revision"]
        if (level == null && revision == null) {
            return ServerMessage.Snapshot(texts, null, null)
        }
        val value = (level as? Json.Num)?.long
        val revisionValue = (revision as? Json.Num)?.long
        if (value == null || value !in 0..MAX_VOLUME || revisionValue == null || revisionValue < 0) {
            throw ProtocolException("invalid_message")
        }
        return ServerMessage.Snapshot(texts, value.toInt(), revisionValue)
    }

    private fun strings(obj: Json.Obj, key: String): List<String> {
        val arr = obj.map[key] as? Json.Arr ?: throw ProtocolException("invalid_message")
        if (arr.items.size > 32) {
            throw ProtocolException("invalid_message")
        }
        val values = arr.items.map {
            val text = (it as? Json.Str)?.text ?: throw ProtocolException("invalid_message")
            if (text.isEmpty() || text.length > 64) {
                throw ProtocolException("invalid_message")
            }
            text
        }
        return values.distinct()
    }

    private fun requiredId(obj: Json.Obj): Pair<String, String> {
        val session = (obj.map["sessionId"] as? Json.Str)?.text
        val offer = (obj.map["offerId"] as? Json.Str)?.text
        if (session == null || offer == null || !isUuid(session) || !isUuid(offer)) {
            throw ProtocolException("invalid_message")
        }
        return session to offer
    }

    private fun optionalId(obj: Json.Obj): Pair<String, String>? {
        if (obj.map["sessionId"] == null && obj.map["offerId"] == null) {
            return null
        }
        return requiredId(obj)
    }

    private fun longField(obj: Json.Obj, key: String): Long {
        val num = obj.map[key] as? Json.Num ?: throw ProtocolException("invalid_message")
        return num.long
    }

    private fun intField(obj: Json.Obj, key: String): Int {
        val value = longField(obj, key)
        if (value !in Int.MIN_VALUE..Int.MAX_VALUE) {
            throw ProtocolException("invalid_message")
        }
        return value.toInt()
    }

    private fun requireUuid(value: String) {
        if (!isUuid(value)) {
            throw ProtocolException("invalid_message")
        }
    }

    private fun isUuid(value: String): Boolean = UUID_RE.matches(value)
}

class LineBuffer {
    private val pending = ByteArrayOutputStream()

    fun push(chunk: ByteArray): List<String> {
        val lines = ArrayList<String>()
        var start = 0
        for (index in chunk.indices) {
            if (chunk[index] == LF) {
                pending.write(chunk, start, index - start)
                lines.add(takeLine())
                start = index + 1
            }
        }
        if (start < chunk.size) {
            pending.write(chunk, start, chunk.size - start)
            if (pending.size() > Protocol.MAX_MESSAGE_BYTES + 1) {
                throw ProtocolException("invalid_message")
            }
        }
        return lines
    }

    fun finish(): List<String> {
        if (pending.size() == 0) {
            return emptyList()
        }
        return listOf(takeLine())
    }

    private fun takeLine(): String {
        val raw = pending.toByteArray()
        pending.reset()
        val body = if (raw.isNotEmpty() && raw.last() == CR) raw.copyOf(raw.size - 1) else raw
        if (body.size > Protocol.MAX_MESSAGE_BYTES) {
            throw ProtocolException("invalid_message")
        }
        if (body.isEmpty()) {
            return ""
        }
        return decode(body)
    }

    private fun decode(body: ByteArray): String {
        return try {
            decoder.reset()
            decoder.decode(java.nio.ByteBuffer.wrap(body)).toString()
        } catch (_: CharacterCodingException) {
            throw ProtocolException("invalid_message")
        }
    }

    private val decoder: CharsetDecoder = StandardCharsets.UTF_8.newDecoder()
        .onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT)

    private companion object {
        const val LF = 0x0A.toByte()
        const val CR = 0x0D.toByte()
    }
}

sealed interface Json {
    data class Obj(val map: Map<String, Json>) : Json
    data class Arr(val items: List<Json>) : Json
    data class Str(val text: String) : Json
    data class Num(val long: Long) : Json
    data class Bool(val value: Boolean) : Json
    data object Null : Json

    companion object {
        fun parse(text: String): Json {
            val parser = Parser(text)
            val value = parser.parseValue()
            parser.skip()
            if (!parser.done()) {
                throw ProtocolException("invalid_message")
            }
            return value
        }

        fun stringify(value: Json): String {
            val out = StringBuilder()
            write(out, value)
            return out.toString()
        }

        private fun write(out: StringBuilder, value: Json) {
            when (value) {
                is Obj -> {
                    out.append('{')
                    var first = true
                    for ((key, item) in value.map) {
                        if (!first) {
                            out.append(',')
                        }
                        first = false
                        writeString(out, key)
                        out.append(':')
                        write(out, item)
                    }
                    out.append('}')
                }
                is Arr -> {
                    out.append('[')
                    value.items.forEachIndexed { index, item ->
                        if (index > 0) {
                            out.append(',')
                        }
                        write(out, item)
                    }
                    out.append(']')
                }
                is Str -> writeString(out, value.text)
                is Num -> out.append(value.long)
                is Bool -> out.append(if (value.value) "true" else "false")
                Null -> out.append("null")
            }
        }

        private fun writeString(out: StringBuilder, text: String) {
            out.append('"')
            for (ch in text) {
                when (ch) {
                    '"' -> out.append("\\\"")
                    '\\' -> out.append("\\\\")
                    '\b' -> out.append("\\b")
                    '\u000C' -> out.append("\\f")
                    '\n' -> out.append("\\n")
                    '\r' -> out.append("\\r")
                    '\t' -> out.append("\\t")
                    else -> if (ch.code < 0x20) {
                        out.append("\\u")
                        out.append(ch.code.toString(16).padStart(4, '0'))
                    } else {
                        out.append(ch)
                    }
                }
            }
            out.append('"')
        }
    }

    private class Parser(private val text: String) {
        private var index = 0

        fun done(): Boolean = index >= text.length

        fun skip() {
            while (index < text.length && text[index].isWhitespace()) {
                index += 1
            }
        }

        fun parseValue(): Json {
            skip()
            if (done()) {
                throw ProtocolException("invalid_message")
            }
            return when (text[index]) {
                '{' -> parseObject()
                '[' -> parseArray()
                '"' -> Str(parseString())
                't' -> literal("true", Bool(true))
                'f' -> literal("false", Bool(false))
                'n' -> literal("null", Null)
                else -> parseNumber()
            }
        }

        private fun parseObject(): Obj {
            index += 1
            val map = LinkedHashMap<String, Json>()
            skip()
            if (peek('}')) {
                index += 1
                return Obj(map)
            }
            while (true) {
                skip()
                if (done() || text[index] != '"') {
                    throw ProtocolException("invalid_message")
                }
                val key = parseString()
                skip()
                if (!peek(':')) {
                    throw ProtocolException("invalid_message")
                }
                index += 1
                map[key] = parseValue()
                skip()
                if (peek('}')) {
                    index += 1
                    return Obj(map)
                }
                if (!peek(',')) {
                    throw ProtocolException("invalid_message")
                }
                index += 1
            }
        }

        private fun parseArray(): Arr {
            index += 1
            val items = ArrayList<Json>()
            skip()
            if (peek(']')) {
                index += 1
                return Arr(items)
            }
            while (true) {
                items.add(parseValue())
                skip()
                if (peek(']')) {
                    index += 1
                    return Arr(items)
                }
                if (!peek(',')) {
                    throw ProtocolException("invalid_message")
                }
                index += 1
            }
        }

        private fun parseString(): String {
            index += 1
            val out = StringBuilder()
            while (index < text.length) {
                val ch = text[index]
                index += 1
                when (ch) {
                    '"' -> return out.toString()
                    '\\' -> out.append(escape())
                    else -> if (ch.code < 0x20) {
                        throw ProtocolException("invalid_message")
                    } else {
                        out.append(ch)
                    }
                }
            }
            throw ProtocolException("invalid_message")
        }

        private fun escape(): Char {
            if (done()) {
                throw ProtocolException("invalid_message")
            }
            val ch = text[index]
            index += 1
            return when (ch) {
                '"', '\\', '/' -> ch
                'b' -> '\b'
                'f' -> '\u000C'
                'n' -> '\n'
                'r' -> '\r'
                't' -> '\t'
                'u' -> {
                    if (index + 4 > text.length) {
                        throw ProtocolException("invalid_message")
                    }
                    val hex = text.substring(index, index + 4)
                    index += 4
                    val code = hex.toIntOrNull(16) ?: throw ProtocolException("invalid_message")
                    code.toChar()
                }
                else -> throw ProtocolException("invalid_message")
            }
        }

        private fun parseNumber(): Num {
            val start = index
            if (peek('-')) {
                index += 1
            }
            if (done() || !text[index].isDigit()) {
                throw ProtocolException("invalid_message")
            }
            if (text[index] == '0') {
                index += 1
            } else {
                while (index < text.length && text[index].isDigit()) {
                    index += 1
                }
            }
            if (index < text.length && (text[index] == '.' || text[index] == 'e' || text[index] == 'E')) {
                throw ProtocolException("invalid_message")
            }
            val raw = text.substring(start, index)
            val long = raw.toLongOrNull() ?: throw ProtocolException("invalid_message")
            return Num(long)
        }

        private fun literal(token: String, value: Json): Json {
            if (!text.startsWith(token, index)) {
                throw ProtocolException("invalid_message")
            }
            index += token.length
            return value
        }

        private fun peek(ch: Char): Boolean = index < text.length && text[index] == ch
    }
}
