import 'package:android/cast_target.dart';
import 'package:android/host_history.dart';
import 'package:android/main.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('empty address does not start Cast', (WidgetTester tester) async {
    SharedPreferences.setMockInitialValues({});
    await tester.pumpWidget(const SoloCastApp());
    await tester.pump();

    final button = tester.widget<FilledButton>(find.byType(FilledButton));
    expect(button.onPressed, isNull);
    expect(find.text('Agree and cast'), findsOneWidget);
    expect(find.byKey(const Key('cast_disclosure')), findsOneWidget);
    expect(find.byKey(const Key('cast_disclosure_box')), findsOneWidget);
    expect(tester.widget<Text>(find.byKey(const Key('cast_disclosure'))).style?.fontSize, 16);
    expect(find.byType(AlertDialog), findsNothing);
    expect(find.text('Continue'), findsNothing);

    await tester.tap(find.byType(FilledButton));
    await tester.pump();
    expect(find.text('Stop'), findsNothing);
  });

  testWidgets('invalid address shows an error without starting Cast', (WidgetTester tester) async {
    SharedPreferences.setMockInitialValues({});
    final calls = <MethodCall>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('io.github.radoslav.solocast/cast'),
      (call) async {
        calls.add(call);
        return null;
      },
    );
    await tester.pumpWidget(const SoloCastApp());
    await tester.pump();

    await tester.enterText(find.byType(TextField).first, 'not an address');
    await tester.pump();
    await tester.tap(find.byType(FilledButton));
    await tester.pump();

    expect(find.byType(AlertDialog), findsNothing);
    expect(tester.widget<Text>(find.byKey(const Key('status'))).data, 'bad address');
    expect(calls.where((call) => call.method == 'start'), isEmpty);
  });

  testWidgets('selected codec is passed to start and token stays out of status', (WidgetTester tester) async {
    SharedPreferences.setMockInitialValues({});
    final calls = <MethodCall>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('io.github.radoslav.solocast/cast'),
      (call) async {
        calls.add(call);
        return null;
      },
    );
    await tester.pumpWidget(const SoloCastApp());
    await tester.pump();

    expect(find.byKey(const Key('token')), findsNothing);

    await tester.tap(find.byKey(const Key('settings')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('token')), findsOneWidget);
    await tester.enterText(find.byKey(const Key('token')), 'secret-token');
    await tester.pump();
    await tester.pageBack();
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('token')), findsNothing);

    await tester.enterText(find.byType(TextField).first, '192.168.1.9');
    await tester.pump();
    await tester.tap(find.text('FLAC'));
    await tester.pump();
    await tester.tap(find.byType(FilledButton));
    await tester.pump();

    expect(calls.where((call) => call.method == 'start'), hasLength(1));
    expect(find.byKey(const Key('cast_disclosure')), findsOneWidget);
    expect(find.byType(AlertDialog), findsNothing);
    final args = calls.firstWhere((call) => call.method == 'start').arguments as Map;
    expect(args['codec'], 'flac');
    expect(args['host'], '192.168.1.9');
    expect(args['port'], 47000);
    expect(args['token'], 'secret-token');
    expect(tester.widget<Text>(find.byKey(const Key('status'))).data, isNot(contains('secret-token')));
  });

  testWidgets('repeated Cast taps start only once', (WidgetTester tester) async {
    SharedPreferences.setMockInitialValues({});
    final calls = <MethodCall>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('io.github.radoslav.solocast/cast'),
      (call) async {
        calls.add(call);
        return null;
      },
    );
    await tester.pumpWidget(const SoloCastApp());
    await tester.pump();

    await tester.enterText(find.byType(TextField).first, '192.168.1.9');
    await tester.pump();
    await tester.tap(find.byType(FilledButton));
    await tester.tap(find.byType(FilledButton));
    await tester.pump();

    expect(calls.where((call) => call.method == 'start'), hasLength(1));
  });

  test('parseTarget keeps the default port', () {
    expect(parseTarget('solocast.local')?.port, 47000);
    expect(parseTarget('10.0.0.2:47001')?.port, 47001);
  });

  test('sameAddress ignores case', () {
    expect(sameAddress('Zen', 'zen'), isTrue);
    expect(sameAddress('zen', 'other'), isFalse);
  });

  test('rememberHost keeps the latest casing and drops duplicates', () {
    expect(rememberHost(['Zen', 'other'], 'zen'), ['zen', 'other']);
    expect(rememberHost(['a', 'b', 'c', 'd', 'e'], 'f'), ['f', 'a', 'b', 'c', 'd']);
    expect(rememberHost(['zen'], 'not an address'), ['zen']);
  });

  testWidgets('another address stops the current cast and starts after disconnect', (WidgetTester tester) async {
    SharedPreferences.setMockInitialValues({
      'cast_hosts': ['Zen', 'other.local'],
    });
    final calls = <MethodCall>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('io.github.radoslav.solocast/cast'),
      (call) async {
        calls.add(call);
        return null;
      },
    );
    await tester.pumpWidget(const SoloCastApp());
    await tester.pump();

    await tester.tap(find.byKey(const Key('hosts')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Zen'));
    await tester.pump();

    expect(tester.widget<PopupMenuButton<String>>(find.byKey(const Key('hosts'))).enabled, isTrue);
    await tester.tap(find.byKey(const Key('hosts')));
    await tester.pumpAndSettle();
    expect(tester.widget<PopupMenuItem<String>>(find.widgetWithText(PopupMenuItem<String>, 'Zen')).enabled, isFalse);
    await tester.tap(find.text('other.local'));
    await tester.pump();

    expect(calls.where((call) => call.method == 'stop'), hasLength(1));
    expect(calls.where((call) => call.method == 'start'), hasLength(1));

    await tester.binding.defaultBinaryMessenger.handlePlatformMessage(
      'io.github.radoslav.solocast/cast_events',
      const StandardMethodCodec().encodeSuccessEnvelope({'type': 'ended', 'text': ''}),
      (_) {},
    );
    await tester.pump();
    await tester.pump();

    final starts = calls.where((call) => call.method == 'start').toList();
    expect(starts, hasLength(2));
    expect((starts.last.arguments as Map)['host'], 'other.local');
  });

  testWidgets('recent address replaces the host and starts without confirmation', (WidgetTester tester) async {
    SharedPreferences.setMockInitialValues({
      'cast_hosts': ['Zen'],
    });
    final calls = <MethodCall>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('io.github.radoslav.solocast/cast'),
      (call) async {
        calls.add(call);
        return null;
      },
    );
    await tester.pumpWidget(const SoloCastApp());
    await tester.pump();
    await tester.enterText(find.byType(TextField).first, '192.168.1.9');
    await tester.pump();

    await tester.tap(find.byKey(const Key('hosts')));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Zen'));
    await tester.pump();

    expect(find.byType(AlertDialog), findsNothing);
    expect(find.text('Continue'), findsNothing);
    expect(find.byKey(const Key('cast_disclosure')), findsOneWidget);
    expect(tester.widget<TextField>(find.byType(TextField).first).controller?.text, 'Zen');
    final starts = calls.where((call) => call.method == 'start').toList();
    expect(starts, hasLength(1));
    expect((starts.single.arguments as Map)['host'], 'Zen');
  });

  testWidgets('recent address starts a cast and can be removed', (WidgetTester tester) async {
    SharedPreferences.setMockInitialValues({
      'cast_hosts': ['Zen', 'zen', 'other.local'],
    });
    final calls = <MethodCall>[];
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('io.github.radoslav.solocast/cast'),
      (call) async {
        calls.add(call);
        return null;
      },
    );
    await tester.pumpWidget(const SoloCastApp());
    await tester.pump();

    await tester.tap(find.byKey(const Key('hosts')));
    await tester.pumpAndSettle();
    expect(find.text('Zen'), findsOneWidget);
    expect(find.text('zen'), findsNothing);
    await tester.tap(find.text('Zen'));
    await tester.pump();

    final args = calls.firstWhere((call) => call.method == 'start').arguments as Map;
    expect(args['host'], 'Zen');
    expect(args['port'], 47000);
  });

  testWidgets('address is remembered only after a casting status', (WidgetTester tester) async {
    SharedPreferences.setMockInitialValues({});
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('io.github.radoslav.solocast/cast'),
      (call) async => null,
    );
    await tester.pumpWidget(const SoloCastApp());
    await tester.pump();

    await tester.enterText(find.byType(TextField).first, '192.168.1.9');
    await tester.pump();
    await tester.tap(find.byType(FilledButton));
    await tester.pump();

    expect(find.byKey(const Key('hosts')), findsNothing);

    await emitCastEvent(tester, {'type': 'status', 'code': 'casting', 'text': 'casting'});

    expect(find.byKey(const Key('hosts')), findsOneWidget);
    await tester.tap(find.byKey(const Key('hosts')));
    await tester.pumpAndSettle();
    expect(find.widgetWithText(PopupMenuItem<String>, '192.168.1.9'), findsOneWidget);
    expect((await SharedPreferences.getInstance()).getStringList('cast_hosts'), ['192.168.1.9']);
  });

  testWidgets('a failed connection does not remember the address', (WidgetTester tester) async {
    SharedPreferences.setMockInitialValues({});
    tester.binding.defaultBinaryMessenger.setMockMethodCallHandler(
      const MethodChannel('io.github.radoslav.solocast/cast'),
      (call) async => null,
    );
    await tester.pumpWidget(const SoloCastApp());
    await tester.pump();

    await tester.enterText(find.byType(TextField).first, '192.168.1.9');
    await tester.pump();
    await tester.tap(find.byType(FilledButton));
    await tester.pump();
    await emitCastEvent(tester, {'type': 'ended', 'code': '', 'text': ''});

    expect(find.byKey(const Key('hosts')), findsNothing);
    expect((await SharedPreferences.getInstance()).getStringList('cast_hosts'), isNull);
  });

  testWidgets('removing an address drops it from the menu', (WidgetTester tester) async {
    SharedPreferences.setMockInitialValues({
      'cast_hosts': ['Zen', 'other.local'],
    });
    await tester.pumpWidget(const SoloCastApp());
    await tester.pump();

    await tester.tap(find.byKey(const Key('settings')));
    await tester.pumpAndSettle();
    expect(find.byKey(const Key('privacy_box')), findsOneWidget);
    expect(find.byKey(const Key('privacy_summary')), findsOneWidget);
    await tester.tap(find.byKey(const Key('remove-Zen')));
    await tester.pump();
    await tester.pageBack();
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const Key('hosts')));
    await tester.pumpAndSettle();
    expect(find.widgetWithText(PopupMenuItem<String>, 'other.local'), findsOneWidget);
    expect(find.text('Zen'), findsNothing);
  });

  testWidgets('settings shows privacy policy url and opens full policy page', (WidgetTester tester) async {
    SharedPreferences.setMockInitialValues({});
    await tester.pumpWidget(const SoloCastApp());
    await tester.pump();

    await tester.tap(find.byKey(const Key('settings')));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('privacy_policy_url')), findsOneWidget);
    expect(find.text('https://radoslav.github.io/solocast/privacy-policy.html'), findsOneWidget);
    expect(find.byKey(const Key('privacy_policy_button')), findsOneWidget);

    await tester.tap(find.byKey(const Key('privacy_policy_button')));
    await tester.pumpAndSettle();

    expect(find.byKey(const Key('privacy_policy_content')), findsOneWidget);
    expect(find.text('SoloCast Privacy Policy'), findsOneWidget);
    expect(find.textContaining('contact.bighub@gmail.com'), findsWidgets);
  });
}

Future<void> emitCastEvent(WidgetTester tester, Map<String, Object?> event) async {
  await tester.binding.defaultBinaryMessenger.handlePlatformMessage(
    'io.github.radoslav.solocast/cast_events',
    const StandardMethodCodec().encodeSuccessEnvelope(event),
    (_) {},
  );
  await tester.pump();
  await tester.pump();
}
