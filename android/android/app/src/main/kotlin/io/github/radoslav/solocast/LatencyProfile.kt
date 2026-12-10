package io.github.radoslav.solocast

data class LatencyProfile(
    val name: String,
    val frameMs: Int,
    val frameSamples: Int,
    val fecAllowed: Boolean,
) {
    val frameBytes: Int = frameSamples * 4
}

object OpusProfiles {
    val frameSizes: List<Int> = listOf(20, 10, 5)

    private val profiles: Map<String, LatencyProfile> = listOf(
        "20-320" to 20,
        "20-280" to 20,
        "20-240" to 20,
        "20-200" to 20,
        "10-160" to 10,
        "10-140" to 10,
        "10-120" to 10,
        "10-100" to 10,
        "5-70" to 5,
        "5-60" to 5,
        "5-50" to 5,
        "5-40" to 5,
    ).associate { (name, frameMs) ->
        name to LatencyProfile(
            name = name,
            frameMs = frameMs,
            frameSamples = frameMs * 48,
            fecAllowed = frameMs != 5,
        )
    }

    fun names(): List<String> = profiles.keys.toList()

    fun lookup(name: String?): LatencyProfile? = name?.let { profiles[it] }

    fun require(name: String): LatencyProfile = lookup(name) ?: throw ProtocolException("invalid_message")

    fun fmtp(profile: LatencyProfile): String {
        val minptime = minOf(profile.frameMs, 10)
        val fec = if (profile.fecAllowed) 1 else 0
        return "minptime=$minptime;useinbandfec=$fec;stereo=1;sprop-stereo=1;maxaveragebitrate=128000"
    }
}
