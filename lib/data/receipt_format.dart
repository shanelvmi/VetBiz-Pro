/// The receipt format a receipt preview starts with and prints in (UX1c).
///
/// The last one chosen is saved on the device under [prefKey]
/// (SharedPreferences), never in Firestore, so each device keeps its own:
/// a counter with a thermal roll printer and an office PC with A4 paper.
/// [key] is the stored string and never changes; what is shown comes from
/// the ARB (receipt_formatThermal, receipt_formatA4).
enum ReceiptFormat {
  thermal('thermal'),
  a4('a4');

  const ReceiptFormat(this.key);

  final String key;

  static const String prefKey = 'receipt_format';

  /// A device that has never chosen starts with Thermal.
  static const ReceiptFormat defaultFormat = thermal;

  /// The format for a stored value. Unknown or missing gives [defaultFormat].
  static ReceiptFormat fromKey(String? key) {
    for (final f in values) {
      if (f.key == key) return f;
    }
    return defaultFormat;
  }
}
