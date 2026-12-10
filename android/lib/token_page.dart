import 'dart:async';

import 'package:android/privacy_policy_page.dart';
import 'package:material_ui/material_ui.dart';

const privacyPolicyUrl = 'https://radoslav.github.io/solocast/privacy-policy.html';

class TokenPage extends StatefulWidget {
  const TokenPage({
    super.key,
    required this.token,
    required this.enabled,
    required this.hosts,
    required this.onRemove,
  });

  final TextEditingController token;
  final bool enabled;
  final List<String> hosts;
  final Future<void> Function(String address) onRemove;

  @override
  State<TokenPage> createState() => _TokenPageState();
}

class _TokenPageState extends State<TokenPage> {
  late List<String> _hosts = List.of(widget.hosts);

  Future<void> _remove(String address) async {
    setState(() {
      _hosts = _hosts.where((item) => item.toLowerCase() != address.toLowerCase()).toList();
    });
    await widget.onRemove(address);
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(
        backgroundColor: Colors.black,
        surfaceTintColor: Colors.black,
        title: const Text('Settings'),
      ),
      body: SafeArea(
        top: false,
        child: ListView(
          padding: const .all(28),
          children: [
            TextField(
              key: const Key('token'),
              controller: widget.token,
              enabled: widget.enabled,
              obscureText: true,
              autocorrect: false,
              style: const TextStyle(fontSize: 28, color: Colors.white),
              decoration: const InputDecoration(labelText: 'Token'),
            ),
            if (_hosts.isNotEmpty) ...[
              const SizedBox(height: 28),
              for (final address in _hosts)
                ListTile(
                  contentPadding: .zero,
                  title: Text(address, style: const TextStyle(fontSize: 22, color: Colors.white)),
                  trailing: IconButton(
                    key: Key('remove-$address'),
                    icon: const Icon(Icons.delete_outline),
                    onPressed: () => unawaited(_remove(address)),
                  ),
                ),
            ],
            const SizedBox(height: 28),
            Container(
              key: const Key('privacy_box'),
              padding: const EdgeInsets.all(16),
              decoration: BoxDecoration(
                color: const Color(0xFF121212),
                border: Border.all(color: Colors.white12),
                borderRadius: BorderRadius.circular(12),
              ),
              child: Column(
                crossAxisAlignment: .start,
                children: [
                  const Text(
                    'Privacy',
                    style: TextStyle(fontSize: 20, fontWeight: .bold, color: Colors.white),
                  ),
                  const SizedBox(height: 8),
                  const Text(
                    'SoloCast captures playback audio only while casting and sends it only to the server address you enter. It does not use the microphone or send audio or analytics to the developer. Recent addresses, codec choice, and optional token are stored locally on this device.',
                    key: Key('privacy_summary'),
                    style: TextStyle(fontSize: 16, height: 1.35, color: Colors.white70),
                  ),
                  const SizedBox(height: 12),
                  OutlinedButton(
                    key: const Key('privacy_policy_button'),
                    onPressed: () {
                      Navigator.of(context).push(
                        MaterialPageRoute<void>(
                          builder: (_) => const PrivacyPolicyPage(),
                        ),
                      );
                    },
                    child: const Text('Read full privacy policy'),
                  ),
                  if (privacyPolicyUrl.isNotEmpty) ...[
                    const SizedBox(height: 12),
                    const SelectableText(
                      privacyPolicyUrl,
                      key: Key('privacy_policy_url'),
                      style: TextStyle(fontSize: 15, color: Colors.white),
                    ),
                  ],
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
