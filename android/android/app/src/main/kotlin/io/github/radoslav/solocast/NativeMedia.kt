package io.github.radoslav.solocast

object NativeMedia {
    init {
        System.loadLibrary("solocast")
    }

    fun gather(codec: String, profile: String): Long {
        val parsed = if (codec == "opus") OpusProfiles.require(profile) else null
        return call { nativeGather(codec, parsed?.frameMs ?: 20, parsed?.let { OpusProfiles.fmtp(it) } ?: "") }
    }

    fun arm() = nativeArm()

    fun cancelGather() = nativeCancelGather()

    fun offer(handle: Long): String = call { nativeOffer(handle) }

    fun setAnswer(handle: Long, sdp: String) = call { nativeSetAnswer(handle, sdp) }

    fun waitConnected(handle: Long, timeoutMs: Int) = call { nativeWaitConnected(handle, timeoutMs) }

    fun waitOpen(handle: Long, timeoutMs: Int): Boolean = nativeWaitOpen(handle, timeoutMs)

    fun sendOpus(handle: Long, packet: ByteArray): Int = nativeSendOpus(handle, packet)

    fun lastTimestamp(handle: Long): Long = nativeLastTimestamp(handle)

    fun sendFlac(handle: Long, message: ByteArray) = call { nativeSendFlac(handle, message) }

    fun bufferedAmount(handle: Long): Long = nativeBufferedAmount(handle)

    fun cancel(handle: Long) = nativeCancel(handle)

    fun closePeer(handle: Long) = nativeClosePeer(handle)

    fun createEncoder(frameMs: Int): Long = call { nativeCreateEncoder(frameMs) }

    fun encode(encoder: Long, pcm: ByteArray): ByteArray? = nativeEncode(encoder, pcm)

    fun destroyEncoder(encoder: Long) = nativeDestroyEncoder(encoder)

    private fun <T> call(block: () -> T): T {
        return try {
            block()
        } catch (err: IllegalStateException) {
            throw ProtocolException(err.message ?: "media_failed")
        }
    }

    private external fun nativeGather(codec: String, frameMs: Int, fmtp: String): Long
    private external fun nativeArm()
    private external fun nativeCancelGather()
    private external fun nativeOffer(handle: Long): String
    private external fun nativeSetAnswer(handle: Long, sdp: String)
    private external fun nativeWaitConnected(handle: Long, timeoutMs: Int)
    private external fun nativeWaitOpen(handle: Long, timeoutMs: Int): Boolean
    private external fun nativeSendOpus(handle: Long, packet: ByteArray): Int
    private external fun nativeLastTimestamp(handle: Long): Long
    private external fun nativeSendFlac(handle: Long, message: ByteArray)
    private external fun nativeBufferedAmount(handle: Long): Long
    private external fun nativeCancel(handle: Long)
    private external fun nativeClosePeer(handle: Long)
    private external fun nativeCreateEncoder(frameMs: Int): Long
    private external fun nativeEncode(encoder: Long, pcm: ByteArray): ByteArray?
    private external fun nativeDestroyEncoder(encoder: Long)
}
