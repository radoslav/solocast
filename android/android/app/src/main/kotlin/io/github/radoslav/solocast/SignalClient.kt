package io.github.radoslav.solocast

import java.io.BufferedOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.Socket
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicBoolean

class SignalClient(
    private val socket: Socket,
    private val onMessage: (ServerMessage) -> Unit,
    private val onFailed: (String) -> Unit,
) {
    private val closed = AtomicBoolean(false)
    private val failed = AtomicBoolean(false)
    private var thread: Thread? = null

    private val outputLock = Any()
    private var output: BufferedOutputStream? = null

    fun start() {
        socket.tcpNoDelay = true
        socket.keepAlive = true
        socket.soTimeout = 0
        output = BufferedOutputStream(socket.getOutputStream())
        thread = Thread({ readLoop() }, "solocast-signal").also { it.start() }
    }

    fun write(json: String) {
        val body = json.toByteArray(StandardCharsets.UTF_8)
        if (body.size > Protocol.MAX_MESSAGE_BYTES) {
            fail("invalid_message")
            return
        }
        val payload = ByteArray(body.size + 1)
        body.copyInto(payload)
        payload[body.size] = LF
        val out = output ?: return
        try {
            synchronized(outputLock) {
                out.write(payload)
                out.flush()
            }
        } catch (_: IOException) {
            fail("connection_closed")
        }
    }

    fun close() {
        if (!closed.compareAndSet(false, true)) {
            return
        }
        try {
            socket.close()
        } catch (_: IOException) {
        }
        thread?.interrupt()
    }

    private fun readLoop() {
        val buffer = ByteArray(8192)
        val lines = LineBuffer()
        try {
            val input: InputStream = socket.getInputStream()
            socket.soTimeout = 0
            while (!closed.get()) {
                val read = input.read(buffer)
                if (read < 0) {
                    for (line in lines.finish()) {
                        dispatch(line)
                    }
                    fail("connection_closed")
                    return
                }
                for (line in lines.push(buffer.copyOf(read))) {
                    dispatch(line)
                }
            }
        } catch (_: ProtocolException) {
            fail("invalid_message")
        } catch (_: IOException) {
            if (!closed.get()) {
                fail("connection_closed")
            }
        }
    }

    private fun dispatch(line: String) {
        if (line.isEmpty() || failed.get()) {
            return
        }
        try {
            onMessage(Protocol.parse(line))
        } catch (err: ProtocolException) {
            fail(err.code)
        }
    }

    private fun fail(code: String) {
        if (failed.compareAndSet(false, true)) {
            onFailed(code)
        }
        close()
    }

    private companion object {
        const val LF = 0x0A.toByte()
    }
}
