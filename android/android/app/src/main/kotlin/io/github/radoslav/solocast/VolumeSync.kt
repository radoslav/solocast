package io.github.radoslav.solocast

internal class VolumeSync {
    data class Local(val level: Int, val seq: Long)

    private data class Remote(val level: Int, val revision: Long)

    private var lastRevision = -1L
    private var nextSeq = 1L
    private var pendingSeq: Long? = null
    private var pendingRemote: Remote? = null

    fun local(level: Int): Local {
        check(nextSeq > 0) { "volume sequence exhausted" }
        val local = Local(level, nextSeq)
        nextSeq += 1
        pendingSeq = local.seq
        pendingRemote = null
        return local
    }

    fun remote(level: Int, revision: Long, ack: Long? = null): Int? {
        val newer = revision > lastRevision
        if (newer) {
            lastRevision = revision
        }

        if (ack != null) {
            if (ack != pendingSeq) {
                return null
            }
            pendingSeq = null
            val pending = pendingRemote
            pendingRemote = null
            return when {
                pending != null && pending.revision > revision -> pending.level
                !newer -> null
                else -> level
            }
        }

        if (!newer) {
            return null
        }
        if (pendingSeq != null) {
            pendingRemote = Remote(level, revision)
            return null
        }
        return level
    }

    fun reset() {
        lastRevision = -1L
        nextSeq = 1L
        pendingSeq = null
        pendingRemote = null
    }
}
