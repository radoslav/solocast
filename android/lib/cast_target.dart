class CastTarget {
  const CastTarget(this.host, this.port);

  final String host;
  final int port;
}

CastTarget? parseTarget(String raw) {
  final text = raw.trim();
  if (text.isEmpty || text.contains(' ')) {
    return null;
  }
  if (text.startsWith('[')) {
    final end = text.indexOf(']');
    if (end <= 1) {
      return null;
    }
    final host = text.substring(1, end);
    if (end == text.length - 1) {
      return CastTarget(host, 47000);
    }
    if (text[end + 1] != ':') {
      return null;
    }
    final port = int.tryParse(text.substring(end + 2));
    if (port == null || port < 1 || port > 65535) {
      return null;
    }
    return CastTarget(host, port);
  }
  final colon = text.lastIndexOf(':');
  if (colon > 0 && text.indexOf(':') == colon) {
    final host = text.substring(0, colon);
    final port = int.tryParse(text.substring(colon + 1));
    if (host.isEmpty || port == null || port < 1 || port > 65535) {
      return null;
    }
    return CastTarget(host, port);
  }
  if (text.contains(':')) {
    return null;
  }
  return CastTarget(text, 47000);
}
