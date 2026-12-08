/// BE1c-2b: the Insights breakdowns the server keeps beside the day summaries
/// (functions/breakdowns.js): dailySummaries/breakdown_{day} and
/// dailyServiceSummaries/breakdown_{day}. Stored names: never rename one
/// without changing the functions too.
class InsightsBreakdown {
  InsightsBreakdown._();

  /// A breakdown's document id is this, then the day ("YYYY-MM-DD"). It sorts
  /// after every day summary's id, so a range of days never includes one.
  static const String docPrefix = 'breakdown_';

  /// Each name is stored under this, then the name (Firestore refuses an
  /// empty field name, and a product may have one).
  static const String keyPrefix = 'k';

  /// The last day id there can be: a range "from a day on" ends here, so it
  /// takes every later day (a record dated ahead counts, as it did read raw).
  static const String lastDayKey = '9999-12-31';

  static const String saleCount = 'saleCount';
  static const String serviceCount = 'serviceCount';
  static const String products = 'products';
  static const String serviceTypes = 'serviceTypes';

  /// True once a name did not fit (too many, or too long): the day is read raw.
  static const String capped = 'capped';

  // Inside one name's entry.
  static const String revenue = 'r';
  static const String items = 'n';
  static const String services = 'c';
}
