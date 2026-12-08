/// BE1c-2a: the facility counters the server keeps
/// (facilities/{f}/counters/{id}, functions/counters.js). Stored names:
/// never rename one without changing the functions too.
class CounterDocs {
  CounterDocs._();

  static const String productStats = 'productStats';
  static const String clientStats = 'clientStats';
}

class CounterFields {
  CounterFields._();

  static const String total = 'total';
  static const String sellable = 'sellable';
  static const String lowStock = 'lowStock';
  static const String types = 'types';

  /// When the server last counted the whole collection; missing = never, and
  /// the app counts from the documents instead.
  static const String rebuiltAt = 'rebuiltAt';
}
