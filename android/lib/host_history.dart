import 'package:android/cast_target.dart';

List<String> uniqueHosts(List<String> hosts) {
  final seen = <String>{};
  final next = <String>[];
  for (final raw in hosts) {
    final text = raw.trim();
    if (text.isEmpty || parseTarget(text) == null) {
      continue;
    }
    if (seen.add(text.toLowerCase())) {
      next.add(text);
    }
    if (next.length == 5) {
      break;
    }
  }
  return next;
}

List<String> rememberHost(List<String> hosts, String raw) {
  final text = raw.trim();
  if (text.isEmpty || parseTarget(text) == null) {
    return hosts;
  }
  return uniqueHosts([text, ...hosts]);
}

bool sameAddress(String left, String right) => left.trim().toLowerCase() == right.trim().toLowerCase();
