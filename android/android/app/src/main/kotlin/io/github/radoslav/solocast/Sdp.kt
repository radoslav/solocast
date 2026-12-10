package io.github.radoslav.solocast

data class SdpProfile(
    val codec: String,
    val direction: String,
    val payloadType: Int?,
    val nack: Boolean,
    val fec: Boolean,
    val profile: String? = null,
)

object Sdp {
    private val SECURE_RTP = setOf("UDP/TLS/RTP/SAVPF", "RTP/SAVPF", "UDP/TLS/RTP/SAVP", "RTP/SAVP")
    private val SCTP = setOf("UDP/DTLS/SCTP", "TCP/DTLS/SCTP", "DTLS/SCTP")

    fun validateOffer(codec: String, sdp: String, profile: String? = null): SdpProfile {
        return try {
            validate("offer", codec, sdp, profile)
        } catch (err: ProtocolException) {
            if (err.code == "no_host_candidate") {
                throw err
            }
            throw ProtocolException("invalid_offer")
        }
    }

    fun validateAnswer(codec: String, offer: SdpProfile, sdp: String): SdpProfile {
        if (offer.codec != codec) {
            throw ProtocolException("invalid_answer")
        }
        val answer = try {
            validate("answer", codec, sdp, offer.profile)
        } catch (_: ProtocolException) {
            throw ProtocolException("invalid_answer")
        }
        if (codec == "opus") {
            if (answer.payloadType != offer.payloadType) {
                throw ProtocolException("invalid_answer")
            }
            if (answer.nack && !offer.nack) {
                throw ProtocolException("invalid_answer")
            }
            return answer.copy(nack = answer.nack && offer.nack)
        }
        return answer
    }

    fun applyOpus(sdp: String, profileName: String): String {
        val profile = OpusProfiles.require(profileName)
        val fmtp = OpusProfiles.fmtp(profile)
        val newline = if (sdp.contains("\r\n")) "\r\n" else "\n"
        val lines = sdp.replace("\r\n", "\n").split('\n')
        val opusPts = lines.mapNotNull { opusPayload(it) }.toSet()
        val written = HashSet<String>()
        val out = ArrayList<String>(lines.size + 2)
        for (line in lines) {
            val payload = opusPayload(line)
            if (payload != null) {
                out.add(line)
                if (written.add(payload)) {
                    out.add("a=fmtp:$payload $fmtp")
                    out.add("a=ptime:${profile.frameMs}")
                }
                continue
            }
            if (fmtpPayload(line) in opusPts) {
                continue
            }
            if (line.lowercase().startsWith("a=ptime:")) {
                continue
            }
            if (profile.frameMs == 5 && isNackLine(line, opusPts)) {
                continue
            }
            out.add(line)
        }
        return out.joinToString(newline)
    }

    private fun validate(kind: String, codec: String, sdp: String, profile: String?): SdpProfile {
        val session = parse(sdp)
        if (session.version != 0) {
            throw ProtocolException("invalid_offer")
        }
        if (session.media.size != 1) {
            throw ProtocolException("invalid_offer")
        }
        val media = session.media[0]
        if (codec == "opus") {
            if (media.type != "audio" || media.protocol !in SECURE_RTP) {
                throw ProtocolException("invalid_offer")
            }
        } else if (codec == "flac") {
            if (media.type != "application" || media.protocol !in SCTP || !media.dataChannel) {
                throw ProtocolException("invalid_offer")
            }
        } else {
            throw ProtocolException("unsupported_codec")
        }
        val iceUfrag = media.iceUfrag ?: session.iceUfrag
        val icePwd = media.icePwd ?: session.icePwd
        val fingerprint = media.fingerprint ?: session.fingerprint
        if (iceUfrag.isNullOrEmpty() || icePwd.isNullOrEmpty() || fingerprint.isNullOrEmpty()) {
            throw ProtocolException("invalid_offer")
        }
        if (kind == "offer" && !media.candidates.any { it.host && it.literal }) {
            throw ProtocolException("no_host_candidate")
        }
        if (kind == "answer" && media.candidates.isNotEmpty() && media.candidates.none { it.host }) {
            throw ProtocolException("invalid_answer")
        }
        val direction = media.direction ?: session.direction ?: "sendrecv"
        if (codec == "flac") {
            return SdpProfile(codec, direction, null, false, false)
        }
        val allowed = if (kind == "offer") setOf("sendonly", "sendrecv") else setOf("recvonly", "sendrecv")
        if (direction !in allowed || !media.rtcpMux) {
            throw ProtocolException("invalid_offer")
        }
        val selected = OpusProfiles.lookup(profile) ?: throw ProtocolException("invalid_offer")
        val frameMs = selected.frameMs
        if (media.ptimeInvalid || media.ptime != frameMs) {
            throw ProtocolException("invalid_offer")
        }
        if (media.maxptimeInvalid || (media.maxptime != null && media.maxptime!! < frameMs)) {
            throw ProtocolException("invalid_offer")
        }
        val payload = selectOpus(media)
        val fec = fmtp(media, payload, frameMs)
        val nack = frameMs != 5 && nack(media, payload)
        return SdpProfile(codec, direction, payload, nack, fec, selected.name)
    }

    private fun selectOpus(media: Media): Int {
        val selected = media.rtp.mapNotNull { (pt, map) ->
            if (map.equals("opus/48000/2", ignoreCase = true)) pt else null
        }
        if (selected.size != 1) {
            throw ProtocolException("invalid_offer")
        }
        return selected[0]
    }

    private fun fmtp(media: Media, payload: Int, frameMs: Int): Boolean {
        val raw = media.fmtp[payload] ?: return false
        var fec = false
        val minptime = minOf(frameMs, 10)
        for (part in raw.split(';')) {
            val item = part.trim()
            if (item.isEmpty()) {
                continue
            }
            val bits = item.split('=', limit = 2)
            val name = bits[0].trim().lowercase()
            val value = bits.getOrNull(1)?.trim()
            val numeric = value != null && value.toIntOrNull()?.toString() == value
            val number = if (numeric) value.toInt() else -1
            when (name) {
                "ptime" -> if (!numeric || number != frameMs) throw ProtocolException("invalid_offer")
                "minptime" -> if (!numeric || number != minptime) throw ProtocolException("invalid_offer")
                "maxptime" -> if (!numeric || number < frameMs) throw ProtocolException("invalid_offer")
                "maxaveragebitrate" -> if (!numeric || number > 128000) throw ProtocolException("invalid_offer")
                "usedtx" -> if (value != "0") throw ProtocolException("invalid_offer")
                "stereo", "sprop-stereo" -> if (value == "0" || value == null) throw ProtocolException("invalid_offer")
                "maxplaybackrate" -> if (value != "0" && value != "48000") throw ProtocolException("invalid_offer")
                "useinbandfec" -> {
                    if (value != "0" && value != "1") throw ProtocolException("invalid_offer")
                    if (frameMs == 5 && value != "0") throw ProtocolException("invalid_offer")
                    fec = value == "1"
                }
            }
        }
        return fec
    }

    private fun opusPayload(line: String): String? {
        if (!line.lowercase().startsWith("a=rtpmap:")) {
            return null
        }
        val rest = line.substringAfter(':')
        val payload = rest.substringBefore(' ')
        val mapping = rest.substringAfter(' ', "")
        if (!mapping.lowercase().startsWith("opus/48000")) {
            return null
        }
        return payload
    }

    private fun fmtpPayload(line: String): String? {
        if (!line.lowercase().startsWith("a=fmtp:")) {
            return null
        }
        val payload = line.substringAfter(':').substringBefore(' ')
        return payload.ifEmpty { null }
    }

    private fun isNackLine(line: String, opusPts: Set<String>): Boolean {
        if (!line.lowercase().startsWith("a=rtcp-fb:")) {
            return false
        }
        val parts = line.substringAfter(':').split(' ').filter { it.isNotEmpty() }
        if (parts.size != 2 || !parts[1].equals("nack", ignoreCase = true)) {
            return false
        }
        return parts[0] == "*" || parts[0] in opusPts
    }

    private fun nack(media: Media, payload: Int): Boolean {
        return media.feedback.any { fb ->
            val parts = fb.split(' ').filter { it.isNotEmpty() }
            if (parts.size < 2) {
                return@any false
            }
            val target = parts[0]
            val type = parts[1].lowercase()
            val subtype = parts.getOrNull(2)
            (target == "*" || target == payload.toString()) && type == "nack" && subtype == null
        }
    }

    private fun parse(sdp: String): Session {
        var version: Int? = null
        var iceUfrag: String? = null
        var icePwd: String? = null
        var fingerprint: String? = null
        var direction: String? = null
        val media = ArrayList<Media>()
        var current: Media? = null
        for (raw in sdp.split('\n')) {
            val line = raw.trimEnd('\r')
            if (line.isEmpty()) {
                continue
            }
            if (line.length < 2 || line[1] != '=') {
                throw ProtocolException("invalid_offer")
            }
            val key = line[0]
            val value = line.substring(2)
            if (key == 'm') {
                current = Media(value)
                media.add(current)
                continue
            }
            val target = current
            if (target == null) {
                when (key) {
                    'v' -> version = value.toIntOrNull()
                    'a' -> {
                        when {
                            value.startsWith("ice-ufrag:") -> iceUfrag = value.substringAfter(':')
                            value.startsWith("ice-pwd:") -> icePwd = value.substringAfter(':')
                            value.startsWith("fingerprint:") -> fingerprint = value.substringAfter(':')
                            value in setOf("sendonly", "recvonly", "sendrecv", "inactive") -> direction = value
                        }
                    }
                }
            } else {
                target.read(key, value)
            }
        }
        return Session(version ?: -1, iceUfrag, icePwd, fingerprint, direction, media)
    }

    private data class Session(
        val version: Int,
        val iceUfrag: String?,
        val icePwd: String?,
        val fingerprint: String?,
        val direction: String?,
        val media: List<Media>,
    )

    private class Media(mline: String) {
        val type: String
        val protocol: String
        val formats: List<String>
        var iceUfrag: String? = null
        var icePwd: String? = null
        var fingerprint: String? = null
        var direction: String? = null
        var rtcpMux = false
        var ptime: Int? = null
        var ptimeInvalid = false
        var maxptime: Int? = null
        var maxptimeInvalid = false
        var dataChannel = false
        val candidates = ArrayList<Candidate>()
        val rtp = LinkedHashMap<Int, String>()
        val fmtp = LinkedHashMap<Int, String>()
        val feedback = ArrayList<String>()

        init {
            val parts = mline.split(' ').filter { it.isNotEmpty() }
            if (parts.size < 3) {
                throw ProtocolException("invalid_offer")
            }
            type = parts[0].lowercase()
            protocol = parts[2].uppercase()
            formats = parts.drop(3)
            dataChannel = formats.any { it.equals("webrtc-datachannel", ignoreCase = true) }
        }

        fun read(key: Char, value: String) {
            if (key != 'a') {
                return
            }
            when {
                value.startsWith("ice-ufrag:") -> iceUfrag = value.substringAfter(':')
                value.startsWith("ice-pwd:") -> icePwd = value.substringAfter(':')
                value.startsWith("fingerprint:") -> fingerprint = value.substringAfter(':')
                value == "rtcp-mux" -> rtcpMux = true
                value.startsWith("ptime:") -> {
                    val parsed = value.substringAfter(':').toIntOrNull()
                    if (parsed == null || parsed.toString() != value.substringAfter(':')) {
                        ptimeInvalid = true
                    } else {
                        ptime = parsed
                    }
                }
                value.startsWith("maxptime:") -> {
                    val parsed = value.substringAfter(':').toIntOrNull()
                    if (parsed == null || parsed.toString() != value.substringAfter(':')) {
                        maxptimeInvalid = true
                    } else {
                        maxptime = parsed
                    }
                }
                value.startsWith("rtpmap:") -> {
                    val body = value.substringAfter(':')
                    val pt = body.substringBefore(' ').toIntOrNull() ?: return
                    rtp[pt] = body.substringAfter(' ', "")
                }
                value.startsWith("fmtp:") -> {
                    val body = value.substringAfter(':')
                    val pt = body.substringBefore(' ').toIntOrNull() ?: return
                    fmtp[pt] = body.substringAfter(' ', "")
                }
                value.startsWith("rtcp-fb:") -> feedback.add(value.substringAfter(':'))
                value.startsWith("candidate:") -> candidates.add(Candidate.parse(value.substringAfter(':')))
                value.startsWith("sctpmap:") -> {
                    if (value.substringAfter(' ').lowercase().contains("webrtc-datachannel")) {
                        dataChannel = true
                    }
                }
                value in setOf("sendonly", "recvonly", "sendrecv", "inactive") -> direction = value
            }
        }
    }

    private data class Candidate(val host: Boolean, val literal: Boolean) {
        companion object {
            fun parse(body: String): Candidate {
                val parts = body.split(' ').filter { it.isNotEmpty() }
                val typ = parts.indexOf("typ")
                val address = parts.getOrNull(4).orEmpty()
                val host = typ >= 0 && parts.getOrNull(typ + 1)?.equals("host", ignoreCase = true) == true
                val literal = host && !address.endsWith(".local", ignoreCase = true) && address.any { it.isDigit() }
                return Candidate(host, literal)
            }
        }
    }
}
