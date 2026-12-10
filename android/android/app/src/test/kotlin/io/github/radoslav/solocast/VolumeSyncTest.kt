package io.github.radoslav.solocast

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class VolumeSyncTest {
    @Test
    fun latestAckAppliesAfterDebouncedSequenceGap() {
        val sync = VolumeSync()
        assertEquals(40, sync.remote(40, revision = 0))

        val first = sync.local(41)
        val second = sync.local(42)
        assertEquals(VolumeSync.Local(41, 1), first)
        assertEquals(VolumeSync.Local(42, 2), second)

        assertNull(sync.remote(40, revision = 0))
        assertNull(sync.remote(41, revision = 1, ack = first.seq))
        assertEquals(42, sync.remote(42, revision = 2, ack = second.seq))
    }

    @Test
    fun staleRevisionsDoNotChangeTheLevelOrPendingAck() {
        val sync = VolumeSync()
        assertEquals(40, sync.remote(40, revision = 2))
        val local = sync.local(41)

        assertNull(sync.remote(99, revision = 2))
        assertNull(sync.remote(100, revision = 1))
        assertEquals(41, sync.remote(41, revision = 3, ack = local.seq))
    }

    @Test
    fun remoteWhilePendingWaitsAndUnexpectedAckHasNoUi() {
        val sync = VolumeSync()
        assertEquals(40, sync.remote(40, revision = 0))
        val local = sync.local(41)

        assertNull(sync.remote(60, revision = 1))
        assertNull(sync.remote(70, revision = 2))
        assertNull(sync.remote(70, revision = 3, ack = local.seq + 1))
        assertEquals(41, sync.remote(41, revision = 4, ack = local.seq))
        assertEquals(80, sync.remote(80, revision = 5))
    }

    @Test
    fun newerPendingRemoteWinsOverOlderMatchingAck() {
        val sync = VolumeSync()
        assertEquals(40, sync.remote(40, revision = 0))
        val local = sync.local(41)

        assertNull(sync.remote(50, revision = 2))
        assertEquals(50, sync.remote(41, revision = 1, ack = local.seq))
    }

    @Test
    fun resetDropsRevisionPendingAckAndSequenceState() {
        val sync = VolumeSync()
        assertEquals(40, sync.remote(40, revision = 4))
        val old = sync.local(41)
        assertNull(sync.remote(60, revision = 5))

        sync.reset()

        assertEquals(50, sync.remote(50, revision = 0))
        assertNull(sync.remote(41, revision = 1, ack = old.seq))
        assertEquals(VolumeSync.Local(51, 1), sync.local(51))
    }
}
