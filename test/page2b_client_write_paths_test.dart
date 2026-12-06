// PAGE2b guard: every path that creates or edits a client writes nameLower
// and phoneKey (the fields search and the A to Z list read), worked out the
// same way the search normalises what is typed. The paths (PAGE2b step 0):
// - Add Client, and the quick add in Add Sale and in Services (both open
//   showAddClientScreen): ClientProvider.addClient
// - Edit Client: ClientProvider.updateClient (Client.toMap)
// - Restore from Trash: ClientProvider.restoreFromTrash
// Sales, services, payments and debtor notes only merge balance, dates or
// notes into an existing client; they never write a name or a phone.
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/data/collections.dart';
import 'package:vetbiz_pro/models/client.dart';
import 'package:vetbiz_pro/providers/client_provider.dart';
import 'package:vetbiz_pro/utils/client_duplicate_matcher.dart';

import 'helpers/fake_firestore.dart';

Future<Map<String, dynamic>> _doc(dynamic fs, String id) async =>
    (await facilityCollection(fs, Collections.clients).doc(id).get()).data()!;

void _expectIndexed(Map<String, dynamic> data, String name, String? phoneKey) {
  expect(data.containsKey('nameLower'), isTrue, reason: 'nameLower missing');
  expect(data.containsKey('phoneKey'), isTrue, reason: 'phoneKey missing');
  expect(data['nameLower'], name.toLowerCase());
  expect(data['phoneKey'], phoneKey);
}

void main() {
  test('the search finds what the stored fields hold: name lower case, phone without 0 / 255 / 00', () {
    for (final phone in ['0712 345 678', '+255712345678', '00255712345678', '255712345678']) {
      final key = Client.searchIndexFields('X', phone)['phoneKey'] as String;
      expect(key, '712345678', reason: phone);
      expect(key.startsWith(ClientDuplicateMatcher.phoneSearchPrefix(phone)!), isTrue, reason: 'search for $phone finds it');
    }
    expect(Client.searchIndexFields('aLiCe Mushi', '')['nameLower'], 'alice mushi');
  });

  test('add (Add Client, quick add in Add Sale and Services) writes both', () async {
    final fs = newFakeFirestore();
    final id = await newClientProvider(fs).addClient(testFacilityId, name: 'alice Mushi', phone: '+255 712 345 678', address: 'Arusha');
    _expectIndexed(await _doc(fs, id), 'alice Mushi', '712345678');
  });

  test('edit refreshes both when the name or phone changed, and adds them to a client without them', () async {
    final fs = newFakeFirestore();
    final provider = newClientProvider(fs);
    final id = await provider.addClient(testFacilityId, name: 'Juma', phone: '0712000000', address: 'Arusha');
    final saved = Client.fromMap(id, await _doc(fs, id));
    await provider.updateClient(testFacilityId, saved.copyWith(name: 'Juma Hamisi', phone: '0754 111 222'));
    _expectIndexed(await _doc(fs, id), 'Juma Hamisi', '754111222');

    // A client stored before the fields existed gets them on its next save;
    // its name and phone are written back unchanged.
    await facilityCollection(fs, Collections.clients).doc('old').set({'name': 'Zawadi', 'phone': '0713 000 111', 'address': ''});
    final old = Client.fromMap('old', await _doc(fs, 'old'));
    await provider.updateClient(testFacilityId, old.copyWith(address: 'Moshi'));
    final after = await _doc(fs, 'old');
    _expectIndexed(after, 'Zawadi', '713000111');
    expect(after['name'], 'Zawadi');
    expect(after['phone'], '0713 000 111');
  });

  test('restore from Trash gives a client trashed before the fields existed both', () async {
    final fs = newFakeFirestore();
    await facilityCollection(fs, Collections.trashClients).doc('t1').set({
      'name': 'Neema',
      'phone': '0715000222',
      'balance': 0,
      'deletedAt': DateTime(2026),
      'deletedBy': testUserEmail,
    });
    await ClientProvider.restoreFromTrash(fs, 't1', testFacilityId, currentUserInfo: testUserInfo);
    final data = await _doc(fs, 't1');
    _expectIndexed(data, 'Neema', '715000222');
    expect(data['name'], 'Neema');
    expect(data['phone'], '0715000222');
  });

  test('no other code writes a client\'s name or phone', () {
    // Files that touch the clients collection AND have a 'name' / 'phone' map
    // key. facility_screen.dart's are the facility document's own fields and
    // a report row (checked PAGE2b). A new file here must write clients only
    // through ClientProvider (Client.searchIndexFields), then be added.
    final hits = <String>{};
    for (final f in Directory('lib').listSync(recursive: true).whereType<File>().where((f) => f.path.endsWith('.dart'))) {
      final src = f.readAsStringSync();
      if (!src.contains('Collections.clients')) continue;
      if (RegExp(r'''['"](name|phone)['"]\s*:''').hasMatch(src)) hits.add(f.uri.pathSegments.last);
    }
    expect(hits, {'client_provider.dart', 'facility_screen.dart'});
    final provider = File('lib/providers/client_provider.dart').readAsStringSync();
    // A map entry: the key starts its line (a ternary `? 'nameLower' : ...`
    // is not a write).
    expect(RegExp(r'''^\s*['"]nameLower['"]\s*:''', multiLine: true).hasMatch(provider), isFalse,
        reason: 'ClientProvider writes nameLower only through Client.searchIndexFields');
    for (final screen in ['lib/screens/sales/add_sale_screen.dart', 'lib/screens/services/add_edit_service_screen.dart']) {
      expect(File(screen).readAsStringSync(), contains('showAddClientScreen(context'), reason: '$screen quick add');
    }
  });
}
