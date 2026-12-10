package io.github.radoslav.solocast

class CastSession(
    val codec: String,
    val sessionId: String,
    val offerId: String,
    private val nowMs: () -> Long,
) {
    var phase = Phase.Handshake
        private set
    var answerSdp: String? = null
        private set
    var active = false
        private set
    var finished = false
        private set
    var failure: String? = null
        private set
    var opusProfile: String? = null
        private set
    var errorProfile: String? = null
        private set

    private var answerDeadline: Long? = null
    private var activeDeadline: Long? = null
    private var finishDeadline: Long? = null

    fun ready(codecs: List<String>, maxMessageBytes: Int, profile: String? = null) {
        if (phase != Phase.Handshake) {
            fail("invalid_state")
            return
        }
        if (maxMessageBytes != Protocol.MAX_MESSAGE_BYTES) {
            fail("invalid_message")
            return
        }
        if (codec !in codecs) {
            fail("unsupported_codec")
            return
        }
        if (codec == "opus") {
            if (OpusProfiles.lookup(profile) == null) {
                fail("invalid_message")
                return
            }
            opusProfile = profile
        }
        phase = Phase.Negotiating
    }

    fun armNegotiation() {
        val now = nowMs()
        answerDeadline = now + Protocol.ANSWER_TIMEOUT_MS
        activeDeadline = now + Protocol.ACTIVE_TIMEOUT_MS
    }

    fun markCasting() {
        if (!active || answerSdp == null) {
            fail("invalid_state")
            return
        }
        phase = Phase.Casting
    }

    fun armFinish() {
        phase = Phase.Finishing
        finishDeadline = nowMs() + Protocol.FINISH_TIMEOUT_MS
    }

    fun onServer(message: ServerMessage) {
        if (failure != null || phase == Phase.Done) {
            return
        }
        if (phase == Phase.Handshake && message !is ServerMessage.Ready && message !is ServerMessage.Error) {
            fail("invalid_state")
            return
        }
        when (message) {
            is ServerMessage.Ready -> ready(message.codecs, message.maxMessageBytes, message.profile)
            is ServerMessage.Error -> onError(message)
            is ServerMessage.Answer -> onAnswer(message)
            is ServerMessage.Active -> if (matches(message.sessionId, message.offerId)) active = true
            is ServerMessage.Finished -> if (matches(message.sessionId, message.offerId)) finished = true
            is ServerMessage.Replaced -> if (matches(message.sessionId, message.offerId)) fail("replaced")
            is ServerMessage.Volume -> Unit
            is ServerMessage.Snapshot -> Unit
            is ServerMessage.Line -> Unit
            ServerMessage.Ignored -> Unit
        }
    }

    fun poll(): String? {
        if (failure != null) {
            return null
        }
        val now = nowMs()
        if (phase == Phase.Negotiating && answerSdp == null && answerDeadline != null && now >= answerDeadline!!) {
            fail("answer_timeout")
            return failure
        }
        if (phase == Phase.Negotiating && !active && activeDeadline != null && now >= activeDeadline!!) {
            fail("active_timeout")
            return failure
        }
        if (phase == Phase.Finishing && !finished && finishDeadline != null && now >= finishDeadline!!) {
            fail("finish_timeout")
            return failure
        }
        return null
    }

    private fun onError(message: ServerMessage.Error) {
        if (!message.fatal) {
            return
        }
        if (message.sessionId != null && !matches(message.sessionId, message.offerId ?: "")) {
            return
        }
        errorProfile = message.profile
        fail(message.code)
    }

    private fun onAnswer(message: ServerMessage.Answer) {
        if (!matches(message.sessionId, message.offerId)) {
            return
        }
        if (message.codec != codec) {
            fail("invalid_answer")
            return
        }
        if (codec == "opus" && message.profile != opusProfile) {
            fail("invalid_answer")
            return
        }
        if (answerSdp == null) {
            answerSdp = message.sdp
            return
        }
        if (answerSdp != message.sdp) {
            fail("invalid_state")
        }
    }

    private fun matches(session: String, offer: String): Boolean = session == sessionId && offer == offerId

    private fun fail(code: String) {
        if (failure == null) {
            failure = code
            phase = Phase.Failed
        }
    }

    enum class Phase { Handshake, Negotiating, Casting, Finishing, Failed, Done }
}
