import 'dart:async';

import 'package:android/cast_target.dart';
import 'package:android/host_history.dart';
import 'package:android/token_page.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _channel = MethodChannel('io.github.radoslav.solocast/cast');
const _events = EventChannel('io.github.radoslav.solocast/cast_events');
const _hostKey = 'cast_host';
const _hostsKey = 'cast_hosts';
const _codecKey = 'cast_codec';
const _tokenKey = 'cast_token';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  SystemChrome.setEnabledSystemUIMode(SystemUiMode.edgeToEdge);
  SystemChrome.setSystemUIOverlayStyle(
    const SystemUiOverlayStyle(
      statusBarColor: Colors.transparent,
      systemNavigationBarColor: Colors.transparent,
      statusBarIconBrightness: Brightness.light,
      systemNavigationBarIconBrightness: Brightness.light,
    ),
  );
  runApp(const SoloCastApp());
}

class SoloCastApp extends StatelessWidget {
  const SoloCastApp({super.key});

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'SoloCast',
      theme: ThemeData(
        useMaterial3: true,
        brightness: .dark,
        scaffoldBackgroundColor: Colors.black,
        canvasColor: Colors.black,
        colorScheme: const ColorScheme.dark(
          surface: Colors.black,
          surfaceContainer: Colors.black,
          primary: Colors.white,
          onPrimary: Colors.black,
          onSurface: Colors.white,
        ),
        textTheme: const TextTheme(
          titleLarge: TextStyle(fontSize: 32, color: Colors.white),
          bodyLarge: TextStyle(fontSize: 28, color: Colors.white),
          bodyMedium: TextStyle(fontSize: 22, color: Colors.white70),
        ),
        inputDecorationTheme: const InputDecorationTheme(
          labelStyle: TextStyle(fontSize: 22, color: Colors.white70),
          hintStyle: TextStyle(fontSize: 22, color: Colors.white38),
        ),
        sliderTheme: const SliderThemeData(
          trackHeight: 16,
          activeTrackColor: Colors.white,
          inactiveTrackColor: Colors.white24,
          thumbColor: Colors.white,
          overlayColor: Colors.white24,
          thumbShape: RoundSliderThumbShape(enabledThumbRadius: 20),
          overlayShape: RoundSliderOverlayShape(overlayRadius: 32),
        ),
      ),
      home: const CastPage(),
    );
  }
}

class CastPage extends StatefulWidget {
  const CastPage({super.key});

  @override
  State<CastPage> createState() => _CastPageState();
}

class _CastPageState extends State<CastPage> {
  final _host = TextEditingController();
  final _token = TextEditingController();
  StreamSubscription<dynamic>? _subscription;
  String _status = '';
  String _codec = 'opus';
  int? _volume;
  bool _casting = false;
  bool _starting = false;
  bool _dragging = false;
  bool _ready = false;
  List<String> _hosts = [];
  String? _connected;
  String? _pending;
  late final Future<void> _loadFuture;

  @override
  void initState() {
    super.initState();
    _host.addListener(() => setState(() {}));
    _token.addListener(_onToken);
    _subscription = _events.receiveBroadcastStream().listen(_onEvent, onError: (_) {});
    _loadFuture = _load();
    unawaited(_loadFuture);
  }

  Future<void> _load() async {
    final prefs = await SharedPreferences.getInstance();
    final saved = prefs.getString(_hostKey);
    final savedHosts = prefs.getStringList(_hostsKey) ?? [];
    final savedCodec = prefs.getString(_codecKey);
    final savedToken = prefs.getString(_tokenKey);
    if (!mounted) {
      return;
    }
    setState(() {
      if (saved != null) {
        _host.text = saved;
      }
      if (savedCodec == 'opus' || savedCodec == 'flac') {
        _codec = savedCodec!;
      }
      if (savedToken != null && savedToken.isNotEmpty) {
        _token.text = savedToken;
      }
      _hosts = uniqueHosts(savedHosts);
    });
    _ready = true;
    await _loadState();
  }

  Future<void> _loadState() async {
    try {
      final raw = await _channel.invokeMethod<Object?>('state');
      if (raw is! Map || !mounted) {
        return;
      }
      final casting = raw['casting'] == true;
      final text = raw['status'];
      final level = raw['volume'];
      setState(() {
        _casting = casting;
        if (text is String) {
          _status = text;
        }
        _volume = level is int ? level : null;
        if (!casting) {
          _volume = null;
          _dragging = false;
        }
      });
    } catch (_) {}
  }

  void _onToken() {
    if (!_ready) {
      return;
    }
    unawaited(_persistToken());
  }

  Future<void> _persistToken() async {
    final prefs = await SharedPreferences.getInstance();
    final secret = _token.text;
    if (secret.isEmpty) {
      await prefs.remove(_tokenKey);
    } else {
      await prefs.setString(_tokenKey, secret);
    }
  }

  void _onEvent(dynamic event) {
    if (event is! Map) {
      return;
    }
    final type = event['type'];
    if (type == 'volume') {
      final level = event['level'];
      if (level is int && !_dragging) {
        setState(() => _volume = level);
      }
      return;
    }
    if (type == 'status') {
      final text = event['text'];
      if (text is String) {
        setState(() => _status = text);
      }
      if (event['code'] == 'casting') {
        unawaited(_rememberConnectedHost());
      }
      return;
    }
    if (type == 'ended') {
      final text = event['text'];
      final next = _pending;
      _pending = null;
      setState(() {
        _casting = false;
        _connected = null;
        _volume = null;
        _dragging = false;
        _status = text is String ? text : '';
      });
      if (next != null) {
        _host.text = next;
        unawaited(_cast());
      }
    }
  }

  Future<void> _cast() async {
    if (_starting || _casting) {
      return;
    }
    final target = parseTarget(_host.text);
    if (target == null) {
      setState(() => _status = 'bad address');
      return;
    }
    final address = _host.text.trim();
    setState(() => _starting = true);
    try {
      final prefs = await SharedPreferences.getInstance();
      await prefs.setString(_hostKey, address);
      await prefs.setString(_codecKey, _codec);
      await _persistToken();
      final secret = _token.text;
      setState(() {
        _casting = true;
        _connected = address;
        _status = '';
        _volume = null;
      });
      await _channel.invokeMethod<void>('start', {
        'host': target.host,
        'port': target.port,
        'codec': _codec,
        if (secret.isNotEmpty) 'token': secret,
      });
    } on PlatformException catch (err) {
      setState(() {
        _casting = false;
        _connected = null;
        _status = err.message ?? 'cast failed';
      });
    } finally {
      setState(() => _starting = false);
    }
  }

  Future<void> _rememberConnectedHost() async {
    await _loadFuture;
    final address = _connected;
    if (!_casting || address == null || address.isEmpty || (_hosts.isNotEmpty && _hosts.first == address)) {
      return;
    }
    final next = rememberHost(_hosts, address);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setStringList(_hostsKey, next);
    if (mounted) {
      setState(() => _hosts = next);
    }
  }

  Future<void> _castAddress(String address) async {
    if (_starting) {
      return;
    }
    if (_connected != null && sameAddress(address, _connected!)) {
      return;
    }
    if (_casting) {
      _pending = address;
      await _stop(keepPending: true);
      return;
    }
    _host.text = address;
    await _cast();
  }

  Future<void> _removeHost(String address) async {
    final next = _hosts.where((item) => item.toLowerCase() != address.toLowerCase()).toList();
    setState(() => _hosts = next);
    final prefs = await SharedPreferences.getInstance();
    await prefs.setStringList(_hostsKey, next);
  }

  Future<void> _stop({bool keepPending = false}) async {
    if (!keepPending) {
      _pending = null;
    }
    try {
      await _channel.invokeMethod<void>('stop');
    } on PlatformException catch (err) {
      setState(() => _status = err.message ?? 'stop failed');
    }
  }

  Future<void> _setVolume(int level) async {
    try {
      await _channel.invokeMethod<void>('volume', {'level': level});
    } on PlatformException catch (err) {
      setState(() => _status = err.message ?? 'volume failed');
    }
  }

  @override
  void dispose() {
    unawaited(_subscription?.cancel());
    _host.dispose();
    _token.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.black,
      appBar: AppBar(
        backgroundColor: Colors.black,
        surfaceTintColor: Colors.black,
        title: const Text('SoloCast'),
        actions: [
          if (_hosts.isNotEmpty)
            PopupMenuButton<String>(
              key: const Key('hosts'),
              color: Colors.white,
              icon: const Icon(Icons.history),
              onSelected: (address) => unawaited(_castAddress(address)),
              itemBuilder: (context) {
                return [
                  for (final address in _hosts)
                    PopupMenuItem(
                      value: address,
                      enabled: _connected == null || !sameAddress(address, _connected!),
                      child: Text(
                        address,
                        style: TextStyle(
                          fontSize: 22,
                          fontWeight: .bold,
                          color: _connected != null && sameAddress(address, _connected!) ? Colors.black38 : Colors.black,
                          decoration: _connected != null && sameAddress(address, _connected!)
                              ? TextDecoration.lineThrough
                              : TextDecoration.none,
                          decorationColor: Colors.black38,
                        ),
                      ),
                    ),
                ];
              },
            ),
          IconButton(
            key: const Key('settings'),
            icon: const Icon(Icons.settings_outlined),
            onPressed: () {
              Navigator.of(context).push(
                MaterialPageRoute<void>(
                  builder: (_) => TokenPage(
                    token: _token,
                    enabled: !_casting,
                    hosts: _hosts,
                    onRemove: _removeHost,
                  ),
                ),
              );
            },
          ),
        ],
      ),
      body: SafeArea(
        top: false,
        child: SingleChildScrollView(
          padding: const .all(28),
          child: _castBody(),
        ),
      ),
    );
  }

  Widget _castBody() {
    final ready = _host.text.trim().isNotEmpty && !_casting && !_starting;
    return Column(
      crossAxisAlignment: .stretch,
      children: [
        TextField(
          controller: _host,
          enabled: !_casting,
          keyboardType: .url,
          style: const TextStyle(fontSize: 28, color: Colors.white),
          decoration: const InputDecoration(
            labelText: 'Address',
            hintText: 'solocast.local',
          ),
        ),
        const SizedBox(height: 16),
        SegmentedButton<String>(
          key: const Key('codec'),
          style: SegmentedButton.styleFrom(
            selectedBackgroundColor: const Color(0xFF2E7D32),
            selectedForegroundColor: Colors.black,
          ),
          segments: const [
            ButtonSegment(value: 'opus', label: Text('Opus')),
            ButtonSegment(value: 'flac', label: Text('FLAC')),
          ],
          selected: {_codec},
          onSelectionChanged: _casting ? null : (next) => setState(() => _codec = next.first),
        ),
        const SizedBox(height: 16),
        Container(
          key: const Key('cast_disclosure_box'),
          padding: const EdgeInsets.all(16),
          decoration: BoxDecoration(
            color: const Color(0xFF121212),
            border: Border.all(color: Colors.white12),
            borderRadius: BorderRadius.circular(12),
          ),
          child: const Text(
            'SoloCast captures audio played by other apps and sends it to the server address you enter. It does not use the microphone or send audio to the developer. Starting or switching a cast means you agree.',
            key: Key('cast_disclosure'),
            style: TextStyle(fontSize: 16, height: 1.35, color: Colors.white70),
          ),
        ),
        const SizedBox(height: 16),
        FilledButton(
          style: FilledButton.styleFrom(
            backgroundColor: _status == 'casting' ? const Color(0xFF2E7D32) : Colors.white,
            foregroundColor: Colors.black,
            disabledBackgroundColor: Colors.white24,
            disabledForegroundColor: Colors.white38,
            minimumSize: const Size.fromHeight(72),
            textStyle: const TextStyle(fontSize: 28),
          ),
          onPressed: _casting ? _stop : (ready ? _cast : null),
          child: Text(_casting ? 'Stop' : 'Agree and cast'),
        ),
        const SizedBox(height: 20),
        Text(
          _status,
          key: const Key('status'),
          textAlign: .center,
          style: const TextStyle(fontSize: 22, color: Colors.white, fontWeight: .bold),
        ),
        if (_volume != null) ...[
          const SizedBox(height: 36),
          Text(
            'Volume $_volume',
            style: const TextStyle(fontSize: 32, color: Colors.white),
          ),
          Slider(
            min: 0,
            max: 150,
            divisions: 150,
            value: _volume!.toDouble(),
            onChangeStart: (_) => _dragging = true,
            onChanged: (value) {
              final level = value.round();
              setState(() => _volume = level);
              unawaited(_setVolume(level));
            },
            onChangeEnd: (_) => _dragging = false,
          ),
        ],
      ],
    );
  }
}
