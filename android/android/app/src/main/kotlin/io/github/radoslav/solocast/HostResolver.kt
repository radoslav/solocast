package io.github.radoslav.solocast

import android.content.Context
import android.net.ConnectivityManager
import android.net.InetAddresses
import android.net.Network
import android.net.NetworkCapabilities
import android.net.wifi.WifiManager
import java.net.DatagramPacket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.MulticastSocket
import java.net.NetworkInterface
import java.net.Socket
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.nio.charset.StandardCharsets
import java.util.concurrent.atomic.AtomicReference

object HostResolver {
    fun cancel() {
        try {
            lookup.getAndSet(null)?.close()
        } catch (_: Exception) {
        }
    }

    fun rewriteLocal(context: Context, sdp: String, stopped: () -> Boolean): String {
        val cache = HashMap<String, String?>()
        val out = StringBuilder()
        for (raw in sdp.split('\n')) {
            val line = raw.trimEnd('\r')
            val rewritten = rewriteCandidate(context, line, cache, stopped)
            if (rewritten != null) {
                out.append(rewritten).append('\n')
            }
        }
        return out.toString()
    }

    private fun rewriteCandidate(
        context: Context,
        line: String,
        cache: MutableMap<String, String?>,
        stopped: () -> Boolean,
    ): String? {
        if (!line.startsWith("a=candidate:")) {
            return line
        }
        val parts = line.substringAfter("a=candidate:").split(' ')
        val address = parts.getOrNull(4) ?: return line
        if (!address.endsWith(".local", ignoreCase = true)) {
            return line
        }
        val resolved = cache.getOrPut(address) {
            lookup(context, address, stopped).firstOrNull()?.hostAddress
        }
        if (resolved == null) {
            return null
        }
        val mutable = parts.toMutableList()
        mutable[4] = resolved
        return "a=candidate:" + mutable.joinToString(" ")
    }

    fun connect(context: Context, host: String, port: Int, stopped: () -> Boolean): Socket {
        if (stopped()) {
            throw IllegalStateException("stopped")
        }
        val addresses = lookup(context, host, stopped)
        if (stopped()) {
            throw IllegalStateException("stopped")
        }
        if (addresses.isEmpty()) {
            throw UnknownHostException(host)
        }
        return dial(addresses, port, stopped)
    }

    private fun lookup(context: Context, host: String, stopped: () -> Boolean): List<InetAddress> {
        literal(host)?.let { return listOf(it) }
        val name = mdnsName(host) ?: return emptyList()
        if (stopped()) {
            return emptyList()
        }
        val network = wifi(context) ?: return emptyList()
        return query(context, network, name, stopped)
    }

    private fun dial(addresses: List<InetAddress>, port: Int, stopped: () -> Boolean): Socket {
        var last: Exception = UnknownHostException("connect")
        val deadline = System.nanoTime() + CONNECT_NS
        for (addr in addresses) {
            if (stopped()) {
                throw IllegalStateException("stopped")
            }
            val left = ((deadline - System.nanoTime()) / 1_000_000L).toInt()
            if (left <= 0) {
                break
            }
            val socket = Socket()
            socket.tcpNoDelay = true
            try {
                socket.connect(InetSocketAddress(addr, port), left)
                if (stopped()) {
                    socket.close()
                    throw IllegalStateException("stopped")
                }
                return socket
            } catch (err: Exception) {
                if (stopped() || err is IllegalStateException) {
                    throw err
                }
                last = err
                try {
                    socket.close()
                } catch (_: Exception) {
                }
            }
        }
        throw last
    }

    private fun query(
        context: Context,
        network: Network,
        name: String,
        stopped: () -> Boolean,
    ): List<InetAddress> {
        val payload = queryPacket(name) ?: return emptyList()
        return withLock(context.applicationContext) {
            val socket = MulticastSocket()
            val found = ArrayList<InetAddress>()
            lookup.set(socket)
            try {
                if (stopped()) {
                    return@withLock emptyList()
                }
                socket.timeToLive = 255
                network.bindSocket(socket)
                join(context.applicationContext, network, socket)
                socket.send(DatagramPacket(payload, payload.size, InetSocketAddress(GROUP, MDNS_PORT)))
                val buf = ByteArray(1500)
                val incoming = DatagramPacket(buf, buf.size)
                val deadline = System.nanoTime() + WAIT_NS
                while (System.nanoTime() < deadline && !stopped()) {
                    val left = ((deadline - System.nanoTime()) / 1_000_000L).toInt()
                    if (left <= 0) {
                        break
                    }
                    socket.soTimeout = left.coerceAtMost(200)
                    try {
                        socket.receive(incoming)
                    } catch (_: SocketTimeoutException) {
                        continue
                    }
                    found.addAll(answers(incoming.data, incoming.length, name))
                }
                rank(found)
            } catch (_: Exception) {
                if (stopped()) emptyList() else rank(found)
            } finally {
                try {
                    socket.close()
                } catch (_: Exception) {
                }
                lookup.compareAndSet(socket, null)
            }
        }
    }

    private fun join(context: Context, network: Network, socket: MulticastSocket) {
        val name = context.getSystemService(ConnectivityManager::class.java)
            ?.getLinkProperties(network)
            ?.interfaceName
            ?: return
        val iface = NetworkInterface.getByName(name) ?: return
        try {
            socket.setNetworkInterface(iface)
            socket.joinGroup(InetSocketAddress(GROUP, 0), iface)
        } catch (_: Exception) {
        }
    }

    private inline fun <T> withLock(context: Context, block: () -> T): T {
        val lock = context.getSystemService(WifiManager::class.java)?.createMulticastLock("solocast")
        lock?.setReferenceCounted(false)
        try {
            lock?.acquire()
        } catch (_: Exception) {
        }
        try {
            return block()
        } finally {
            try {
                if (lock?.isHeld == true) {
                    lock.release()
                }
            } catch (_: Exception) {
            }
        }
    }

    private fun wifi(context: Context): Network? {
        val manager = context.getSystemService(ConnectivityManager::class.java) ?: return null
        val active = manager.activeNetwork
        if (active != null && isWifi(manager, active)) {
            return active
        }
        return manager.allNetworks.firstOrNull { isWifi(manager, it) }
    }

    private fun isWifi(manager: ConnectivityManager, network: Network): Boolean {
        val caps = manager.getNetworkCapabilities(network) ?: return false
        return caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) &&
            !caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)
    }

    private fun mdnsName(host: String): String? {
        var name = host.trim()
        if (name.endsWith(".")) {
            name = name.dropLast(1)
        }
        if (name.isEmpty() || name.contains(' ')) {
            return null
        }
        if (name.endsWith(".local", ignoreCase = true)) {
            return name
        }
        if (!name.contains('.')) {
            return "$name.local"
        }
        return null
    }

    private fun literal(host: String): InetAddress? {
        var text = host.trim()
        if (text.startsWith("[") && text.endsWith("]") && text.length > 2) {
            text = text.substring(1, text.length - 1)
        }
        if (!InetAddresses.isNumericAddress(text)) {
            return null
        }
        return InetAddresses.parseNumericAddress(text)
    }

    private fun queryPacket(name: String): ByteArray? {
        val encoded = encodeName(name) ?: return null
        val packet = ByteArray(12 + (encoded.size + 4) * 2)
        packet[5] = 2
        val pos = writeQuestion(packet, 12, encoded, 1)
        writeQuestion(packet, pos, encoded, 28)
        return packet
    }

    private fun answers(packet: ByteArray, length: Int, name: String): List<InetAddress> {
        if (length < 12 || length > packet.size || packet[2].toInt() and 0x80 == 0) {
            return emptyList()
        }
        var pos = 12
        repeat(u16(packet, 4)) {
            pos = skipName(packet, length, pos)?.plus(4) ?: return emptyList()
            if (pos > length) {
                return emptyList()
            }
        }
        val found = ArrayList<InetAddress>()
        pos = records(packet, length, pos, u16(packet, 6), name, found) ?: return found
        pos = records(packet, length, pos, u16(packet, 8), null, null) ?: return found
        records(packet, length, pos, u16(packet, 10), name, found)
        return found
    }

    private fun encodeName(name: String): ByteArray? {
        val parts = ArrayList<ByteArray>()
        var size = 1
        for (label in name.split('.')) {
            val bytes = label.toByteArray(StandardCharsets.UTF_8)
            if (label.isEmpty() || bytes.size > 63) {
                return null
            }
            parts.add(bytes)
            size += 1 + bytes.size
        }
        if (size > 255) {
            return null
        }
        val out = ByteArray(size)
        var pos = 0
        for (bytes in parts) {
            out[pos] = bytes.size.toByte()
            pos += 1
            bytes.copyInto(out, pos)
            pos += bytes.size
        }
        return out
    }

    private fun writeQuestion(packet: ByteArray, pos: Int, name: ByteArray, type: Int): Int {
        name.copyInto(packet, pos)
        var at = pos + name.size
        packet[at] = (type shr 8).toByte()
        packet[at + 1] = type.toByte()
        packet[at + 2] = 0x80.toByte()
        packet[at + 3] = 1
        return at + 4
    }

    private fun records(
        packet: ByteArray,
        length: Int,
        start: Int,
        count: Int,
        name: String?,
        found: MutableList<InetAddress>?,
    ): Int? {
        var pos = start
        repeat(count) {
            val parsed = readName(packet, length, pos, 0) ?: return null
            val next = parsed.second
            if (next + 10 > length) {
                return null
            }
            val type = u16(packet, next)
            val rdlen = u16(packet, next + 8)
            val rdata = next + 10
            val end = rdata + rdlen
            if (end > length) {
                return null
            }
            if (name != null && found != null && parsed.first.equals(name, ignoreCase = true)) {
                address(packet, rdata, rdlen, type)?.let { found.add(it) }
            }
            pos = end
        }
        return pos
    }

    private fun skipName(packet: ByteArray, length: Int, pos: Int): Int? {
        return readName(packet, length, pos, 0)?.second
    }

    private fun readName(packet: ByteArray, length: Int, pos: Int, depth: Int): Pair<String, Int>? {
        if (depth > 8 || pos < 0 || pos >= length) {
            return null
        }
        val labels = ArrayList<String>()
        var at = pos
        var end = -1
        var hops = 0
        while (at < length && hops < 64) {
            hops += 1
            val len = packet[at].toInt() and 0xff
            if (len == 0) {
                if (end < 0) {
                    end = at + 1
                }
                break
            }
            if (len and 0xc0 == 0xc0) {
                if (at + 1 >= length) {
                    return null
                }
                if (end < 0) {
                    end = at + 2
                }
                val ptr = ((len and 0x3f) shl 8) or (packet[at + 1].toInt() and 0xff)
                val rest = readName(packet, length, ptr, depth + 1) ?: return null
                if (rest.first.isNotEmpty()) {
                    labels.add(rest.first)
                }
                break
            }
            if (len > 63 || at + 1 + len > length) {
                return null
            }
            labels.add(String(packet, at + 1, len, StandardCharsets.UTF_8))
            at += 1 + len
        }
        if (end < 0) {
            return null
        }
        return labels.joinToString(".") to end
    }

    private fun address(packet: ByteArray, rdata: Int, rdlen: Int, type: Int): InetAddress? {
        if (type == 1 && rdlen == 4) {
            return InetAddress.getByAddress(packet.copyOfRange(rdata, rdata + 4))
        }
        if (type == 28 && rdlen == 16) {
            return InetAddress.getByAddress(packet.copyOfRange(rdata, rdata + 16))
        }
        return null
    }

    private fun rank(addresses: List<InetAddress>): List<InetAddress> {
        return addresses
            .filter { !it.isAnyLocalAddress && !it.isLoopbackAddress && !it.isLinkLocalAddress }
            .distinctBy { it.hostAddress }
            .sortedBy { if (it is Inet4Address) if (it.isSiteLocalAddress) 0 else 1 else 2 }
    }

    private fun u16(packet: ByteArray, pos: Int): Int {
        return ((packet[pos].toInt() and 0xff) shl 8) or (packet[pos + 1].toInt() and 0xff)
    }

    private val lookup = AtomicReference<MulticastSocket?>(null)
    private val GROUP: InetAddress = InetAddresses.parseNumericAddress("224.0.0.251")
    private const val MDNS_PORT = 5353
    private const val WAIT_NS = 1_500_000_000L
    private const val CONNECT_NS = 5_000_000_000L
}
