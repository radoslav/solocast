import 'package:material_ui/material_ui.dart';

class PrivacyPolicyPage extends StatelessWidget {
  const PrivacyPolicyPage({super.key});

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(
        backgroundColor: Colors.black,
        surfaceTintColor: Colors.black,
        title: const Text('Privacy Policy'),
      ),
      body: SafeArea(
        top: false,
        child: ListView(
          key: const Key('privacy_policy_content'),
          padding: const .all(24),
          children: const [
            Text(
              'SoloCast Privacy Policy',
              style: TextStyle(fontSize: 26, fontWeight: .bold, color: Colors.white),
            ),
            SizedBox(height: 8),
            Text(
              'Effective date: 2026-12-10\nDeveloper: bighub\nContact: contact.bighub@gmail.com',
              style: TextStyle(fontSize: 15, height: 1.4, color: Colors.white60),
            ),
            SizedBox(height: 24),
            _PolicySection(
              title: '1. Overview',
              body:
                  'SoloCast is an Android audio casting client developed by bighub. It captures playback audio played by other apps on your device and streams it directly to a SoloCast server address that you enter on your network.',
            ),
            _PolicySection(
              title: '2. Audio Data and Permissions',
              body:
                  'Playback audio capture (FOREGROUND_SERVICE_MEDIA_PROJECTION and RECORD_AUDIO): SoloCast uses Android AudioPlaybackCapture only while an active cast session is running. Android requires the RECORD_AUDIO permission and a MediaProjection consent prompt to capture internal playback audio. SoloCast does not access the microphone, does not record audio to storage, and does not send audio to bighub or any third party. Captured audio is streamed in real time solely to the server address you enter. Media is encrypted via WebRTC (DTLS/SRTP); local network TCP signaling and any optional authentication token are sent directly to your chosen server without TLS.\n\n'
                  'Notifications (POST_NOTIFICATIONS): Used only to display the ongoing foreground service notification while casting so you can see status, adjust volume, or stop casting.\n\n'
                  'Network access (INTERNET, ACCESS_NETWORK_STATE, CHANGE_WIFI_MULTICAST_STATE): Used solely to resolve local .local mDNS hostnames over Wi-Fi and connect directly to the server address you enter.',
            ),
            _PolicySection(
              title: '3. Local Storage on Your Device',
              body:
                  'SoloCast stores your last server address, up to 5 recent addresses, your selected codec (Opus or FLAC), and an optional authentication token locally on your device using Android SharedPreferences. Cloud backup and device-to-device transfer of app preferences are disabled so this data stays only on your device.',
            ),
            _PolicySection(
              title: '4. No Data Collection or Third-Party Sharing',
              body:
                  'SoloCast does not require an account, does not contain ads, does not use analytics or crash-reporting SDKs, and does not collect, sell, or share personal data with bighub or any third party.',
            ),
            _PolicySection(
              title: '5. Data Retention and Deletion',
              body:
                  'Playback audio is processed only in memory in real time and is never stored. You can remove individual saved addresses in Settings, clear the optional token in Settings, or erase all locally stored preferences at any time via Android Settings (Clear storage) or by uninstalling SoloCast.',
            ),
            _PolicySection(
              title: '6. Children\'s Privacy',
              body:
                  'SoloCast does not knowingly collect personal information from children.',
            ),
            _PolicySection(
              title: '7. Changes and Contact',
              body:
                  'If this Privacy Policy changes, the updated version will be published with a new effective date. For privacy questions, contact bighub at contact.bighub@gmail.com.',
            ),
          ],
        ),
      ),
    );
  }
}

class _PolicySection extends StatelessWidget {
  const _PolicySection({required this.title, required this.body});

  final String title;
  final String body;

  @override
  Widget build(BuildContext context) {
    return Padding(
      padding: const .only(bottom: 20),
      child: Column(
        crossAxisAlignment: .start,
        children: [
          Text(
            title,
            style: const TextStyle(fontSize: 19, fontWeight: .bold, color: Colors.white),
          ),
          const SizedBox(height: 8),
          Text(
            body,
            style: const TextStyle(fontSize: 16, height: 1.45, color: Colors.white70),
          ),
        ],
      ),
    );
  }
}
