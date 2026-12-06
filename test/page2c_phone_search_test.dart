// PAGE2c: a Clients search by phone number, on PC/tablet (A to Z, byName)
// and on the phone (newest-first list), finds a client by any common way of
// typing the start of the number. The typed text goes through
// ClientDuplicateMatcher.phoneSearchPrefix, the one normaliser both lists
// use; phoneKey (how a number is stored) is unchanged, so every stored value
// still matches. Text with a letter searches names, as before. One query per
// search, at most pageSize + 1 documents (PC/tablet) or pageSize (phone).
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/config/app_limits.dart';
import 'package:vetbiz_pro/data/collections.dart';
import 'package:vetbiz_pro/screens/clients/clients_screen.dart';
import 'package:vetbiz_pro/utils/client_duplicate_matcher.dart';

import 'helpers/counting_firestore.dart';
import 'helpers/fake_firestore.dart';
import 'helpers/phone_list_harness.dart';
import 'helpers/test_clock.dart';

/// The ways the same number 0712 345 678 is saved.
const _stored = ['0712 345 678', '+255 712 345 678', '255712345678', '0712345678'];

/// The ways the start of it is typed.
const _typed = ['0712', '712', '0712 345', '255712', '+255 712', '(0712) 345', '0712-345', '00255 712'];

Future<void> _client(FirebaseFirestore fs, String id, String name, String phone, {DateTime? created}) =>
    facilityCollection(fs, Collections.clients).doc(id).set({
      'name': name,
      'nameLower': name.toLowerCase(),
      'phone': phone,
      // Exactly what Client.searchIndexFields stores (unchanged by PAGE2c).
      'phoneKey': ClientDuplicateMatcher.phoneKey(phone),
      'types': ['Farmer'],
      'status': 'Active',
      'balance': 0,
      'createdAt': Timestamp.fromDate(created ?? testNow),
    });

/// The names [typed] finds when Asha is saved with [stored] (Baraka has
/// another number), on the PC/tablet list or the phone list.
Future<List<String>> _search(String stored, String typed, {required bool byName}) async {
  final db = CountingFirestore();
  await _client(db.inner, 'c1', 'Asha Juma', stored);
  await _client(db.inner, 'c2', 'Baraka 0712', '0754 111 222');
  final provider = newClientProvider(db);
  final signature = provider.updateClientsListFilters(
      facilityId: testFacilityId, searchTerm: typed, typeFilter: 'All', statusFilter: 'All', byName: byName);
  await provider.clientsListController.openSession(signature);
  final names = provider.clientsListController.items.map((c) => c.name).toList();
  provider.dispose();
  return names;
}

void main() {
  group('the normaliser', () {
    test('every typed variant is a prefix of the stored phoneKey of every saved form', () {
      for (final stored in _stored) {
        final key = ClientDuplicateMatcher.phoneKey(stored)!;
        expect(key, '712345678', reason: 'phoneKey unchanged: $stored');
        for (final typed in _typed) {
          final prefix = ClientDuplicateMatcher.phoneSearchPrefix(typed);
          expect(prefix, isNotNull, reason: typed);
          expect(key.startsWith(prefix!), isTrue, reason: '"$typed" -> "$prefix" vs "$key"');
        }
      }
    });

    test('a letter, or fewer than 3 digits, is a name search', () {
      expect(ClientDuplicateMatcher.phoneSearchPrefix('asha 0712'), isNull);
      expect(ClientDuplicateMatcher.phoneSearchPrefix('0712a'), isNull);
      expect(ClientDuplicateMatcher.phoneSearchPrefix('07'), isNull);
      expect(ClientDuplicateMatcher.phoneSearchPrefix('+ 0 7'), isNull);
      expect(ClientDuplicateMatcher.phoneSearchPrefix('255'), isNull, reason: 'nothing left after the country code');
      expect(ClientDuplicateMatcher.phoneSearchPrefix('071'), '71');
    });
  });

  for (final byName in [true, false]) {
    final where = byName ? 'PC/tablet' : 'phone';
    group(where, () {
      for (final stored in _stored) {
        for (final typed in _typed) {
          test('saved "$stored", typed "$typed": found', () async {
            expect(await _search(stored, typed, byName: byName), ['Asha Juma']);
          });
        }
      }

      test('a wrong number finds nothing', () async {
        expect(await _search('0712 345 678', '0799', byName: byName), isEmpty);
        expect(await _search('0712 345 678', '0712 999', byName: byName), isEmpty);
      });

      test('name search unchanged, any case', () async {
        expect(await _search('0712 345 678', 'ASH', byName: byName), ['Asha Juma']);
        expect(await _search('0712 345 678', 'bar', byName: byName), ['Baraka 0712']);
      });

      test('letters and digits search by name', () async {
        expect(await _search('0712 345 678', 'baraka 07', byName: byName), ['Baraka 0712'],
            reason: 'a name prefix, not Asha\'s number');
      });

      test('one search is one query of at most pageSize + 1 documents', () async {
        final db = CountingFirestore();
        for (var i = 0; i < 60; i++) {
          await _client(db.inner, 'c$i', 'Client $i', '0712 345 ${i.toString().padLeft(3, '0')}',
              created: testNow.subtract(Duration(minutes: i)));
        }
        final provider = newClientProvider(db);
        final signature = provider.updateClientsListFilters(
            facilityId: testFacilityId, searchTerm: '0712 345', typeFilter: 'All', statusFilter: 'All', byName: byName);
        db.resetCounts();
        await provider.clientsListController.openSession(signature);
        expect(db.gets, 1);
        expect(db.reads, lessThanOrEqualTo(AppLimits.pageSize + 1));
        expect(provider.clientsListController.items, hasLength(AppLimits.pageSize));
        provider.dispose();
      });
    });
  }

  // A keystroke burst on the screen: the debounce sends one query.
  for (final (where, size) in const [('phone 360', Size(360, 780)), ('PC/tablet 1200', Size(1200, 800))]) {
    ph5TestWidgets('$where: typing a number quickly runs one query, and finds the client', (tester) async {
      final db = CountingFirestore();
      await tester.runAsync(() async {
        await _client(db.inner, 'c1', 'Asha Juma', '0712 345 678');
        await _client(db.inner, 'c2', 'Baraka Mushi', '0754 111 222');
      });
      await pumpPh5(tester, (fs) => ClientsScreen(firestore: fs), size: size, pushed: true, firestore: db);
      if (size.width < 400) {
        await tester.tap(find.byTooltip('Search'));
        await ph5Settle(tester);
      }
      final field = find.descendant(of: find.byType(ClientsScreen), matching: find.byType(TextField)).first;
      db.resetCounts();
      for (final text in ['0', '07', '071', '0712', '0712 3']) {
        await tester.enterText(field, text);
        await tester.pump(const Duration(milliseconds: 100));
      }
      await tester.pump(const Duration(seconds: 1));
      await ph5Settle(tester);
      expect(db.gets, 1);
      expect(find.text('Asha Juma'), findsWidgets);
      expect(find.text('Baraka Mushi'), findsNothing);
    });
  }
}
