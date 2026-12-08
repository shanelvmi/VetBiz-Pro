// BE1c-2a: ClientProvider's figures without the whole-clients listener: the
// server's counter followed live (one document, the same reads for 50 and
// 500 clients), counted from the clients only while it is not built (and
// again after a write here), a wipe and a restore, the Clients cards' two
// queries, one client read once, and the Dashboard's prefix search (owner
// decision).
import 'package:cloud_firestore/cloud_firestore.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/data/collections.dart';
import 'package:vetbiz_pro/data/facility_counters.dart';
import 'package:vetbiz_pro/utils/client_duplicate_matcher.dart';

import 'helpers/counter_seed.dart';
import 'helpers/counting_firestore.dart';
import 'helpers/fake_firestore.dart';

Future<void> _settle() => Future<void>.delayed(const Duration(milliseconds: 30));

DocumentReference<Map<String, dynamic>> _clientCounter(FirebaseFirestore fs) =>
    facilityDoc(fs).collection(Collections.counters).doc(CounterDocs.clientStats);

Future<void> _seedClients(FirebaseFirestore fs, int count) async {
  for (var i = 0; i < count; i++) {
    final name = 'Client ${i.toString().padLeft(4, '0')}';
    final phone = '0712${i.toString().padLeft(6, '0')}';
    await facilityCollection(fs, Collections.clients).doc('c$i').set({
      'name': name,
      'nameLower': name.toLowerCase(),
      'phone': phone,
      'phoneKey': ClientDuplicateMatcher.phoneKey(phone),
      'types': [if (i % 3 == 0) 'Vet' else 'Farmer'],
      'createdAt': Timestamp.fromDate(DateTime(2026, 1, 1).add(Duration(minutes: i))),
    });
  }
}

void main() {
  group('ClientProvider', () {
    test('follows the built counter live: one document, nothing that grows with the clients', () async {
      final reads = <int>[];
      for (final count in const [50, 500]) {
        final db = CountingFirestore();
        await _seedClients(db.inner, count);
        await seedClientCounter(db.inner);
        final provider = newClientProvider(db)..listenToClientCounts(testFacilityId);
        await _settle();
        expect(provider.totalClients, count);
        reads.add(db.reads);
        // The server counts a new client (as updateClientCounters would).
        await _clientCounter(db.inner).update({'total': count + 1, 'types.Vet': FieldValue.increment(1)});
        await _settle();
        expect(provider.totalClients, count + 1);
        provider.dispose();
      }
      expect(reads, [1, 1]);
    });

    test('not built: counted from the clients, and again after a client is added here', () async {
      final fs = newFakeFirestore();
      await _seedClients(fs, 5);
      final provider = newClientProvider(fs)..listenToClientCounts(testFacilityId);
      await _settle();
      expect(provider.totalClients, 5);
      await provider.addClient(testFacilityId, name: 'New One', phone: '0754000000', address: 'Moshi', types: const ['Vet']);
      await _settle();
      expect(provider.totalClients, 6);
      expect(provider.counts!.types['Vet'], 3, reason: 'c0 and c3 are Vets, and the new one');
      provider.dispose();
    });

    test('a wipe (no counter, no clients) shows 0; restored clients are counted', () async {
      final fs = newFakeFirestore();
      final provider = newClientProvider(fs)..listenToClientCounts(testFacilityId);
      await _settle();
      expect((provider.hasLoaded, provider.totalClients), (true, 0));
      provider.dispose();
      await _seedClients(fs, 3);
      await seedClientCounter(fs); // the server builds it on the restore
      final again = newClientProvider(fs)..listenToClientCounts(testFacilityId);
      await _settle();
      expect(again.totalClients, 3);
      again.dispose();
    });

    test('the Clients cards: new this month and the newest, two reads', () async {
      final db = CountingFirestore();
      await _seedClients(db.inner, 30);
      await seedClientCounter(db.inner);
      final provider = newClientProvider(db)..listenToClientCounts(testFacilityId);
      await _settle();
      db.resetCounts();
      await provider.loadCardExtras();
      expect(db.reads, 2);
      expect(provider.lastAdded!.name, 'Client 0029');
      expect(provider.newThisMonth, 0, reason: 'seeded in January 2026');
      provider.dispose();
    });

    test('one client by id: one read, then kept', () async {
      final db = CountingFirestore();
      await _seedClients(db.inner, 10);
      final provider = newClientProvider(db);
      expect(provider.knownClient(testFacilityId, 'c4').known, isFalse);
      final c = await provider.clientById(testFacilityId, 'c4');
      expect(c!.phone, '0712000004');
      expect(provider.knownClient(testFacilityId, 'c4').client!.phone, '0712000004');
      final reads = db.reads;
      await provider.clientById(testFacilityId, 'c4');
      expect(db.reads, reads, reason: 'kept for the session');
      expect(await provider.clientById(testFacilityId, 'gone'), isNull);
      provider.dispose();
    });

    test('the Dashboard search: name or phone prefix, at most the room left', () async {
      final db = CountingFirestore();
      await _seedClients(db.inner, 30);
      final provider = newClientProvider(db);
      final byName = await provider.searchClientsByNameOrPhone(testFacilityId, 'client 002', limit: 8);
      expect(byName.map((c) => c.name), ['Client 0020', 'Client 0021', 'Client 0022', 'Client 0023', 'Client 0024', 'Client 0025', 'Client 0026', 'Client 0027']);
      final byPhone = await provider.searchClientsByNameOrPhone(testFacilityId, '0712 000 01', limit: 3);
      expect(byPhone.map((c) => c.phone), ['0712000010', '0712000011', '0712000012']);
      expect(await provider.searchClientsByNameOrPhone(testFacilityId, 'lient', limit: 8), isEmpty,
          reason: 'a prefix search: the middle of a name no longer matches');
      provider.dispose();
    });
  });
}
