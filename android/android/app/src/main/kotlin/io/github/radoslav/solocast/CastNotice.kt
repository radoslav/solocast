package io.github.radoslav.solocast

object CastNotice {
    const val STEP = 5
    const val CONNECTING = "connecting"

    fun step(level: Int?, delta: Int): Int? {
        if (level == null || level !in 0..Protocol.MAX_VOLUME) {
            return null
        }
        return (level + delta).coerceIn(0, Protocol.MAX_VOLUME)
    }

    fun statusText(code: String?, profile: String? = null): String {
        if (code.isNullOrEmpty()) {
            return CONNECTING
        }
        val label = Protocol.label(code)
        if (profile.isNullOrEmpty()) {
            return label
        }
        return "$label ($profile)"
    }
}
