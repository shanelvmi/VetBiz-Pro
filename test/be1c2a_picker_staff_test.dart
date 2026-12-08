// BE1c-2a (Step 0 finding): the facility picker counted the team of the
// first 30 facilities only (one arrayContainsAny query, capped at 30 values).
// Now it asks in pieces of 30: a facility past the 30th shows its team too,
// and an assistant of two facilities in different pieces counts once in each.
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/data/collections.dart';
import 'package:vetbiz_pro/screens/facilities/facility_picker_screen.dart';
import 'package:vetbiz_pro/widgets/facility_pick_card.dart';

import 'helpers/fake_firestore.dart';
import 'helpers/phone_list_harness.dart';

const _n = 35;

void main() {
  ph5TestWidgets('team counts past the 30th facility', (tester) async {
    await pumpPh5(
      tester,
      (fs) => FacilityPickerScreen(
        facilities: [
          for (var i = 1; i <= _n; i++) {'facilityId': 'f$i', 'facilityName': 'Facility $i', 'facilityType': 'Agrovet'},
        ],
        role: 'admin',
        firestore: fs,
        uid: testUserId,
      ),
      // Tall enough that every card is built.
      size: const Size(1200, 4000),
      seed: (fs) async {
        for (var i = 1; i <= _n; i++) {
          await fs.collection(Collections.facilities).doc('f$i').set({'name': 'Facility $i', 'status': 'active'});
        }
        await fs.collection(Collections.users).doc('a1').set({'role': 'assistant', 'facilityIds': ['f33']});
        await fs.collection(Collections.users).doc('a2').set({'role': 'assistant', 'facilityIds': ['f2', 'f33']});
        await fs.collection(Collections.users).doc(testUserId).set({'role': 'admin', 'fullName': 'Asha Mushi'});
      },
    );
    int staff(String id) => tester.widget<FacilityPickCard>(find.byKey(ValueKey('facilityPickCard-$id'))).staffCount;
    expect(staff('f33'), 2, reason: 'past the 30th: was 0');
    expect(staff('f2'), 1);
    expect(staff('f1'), 0);
  });
}
