import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:pdf/pdf.dart';

/// Every text drawn in a PDF, in order, joined by spaces: the deflated
/// content streams' literal strings (the standard fonts write `[(word)]TJ`).
/// FN1 first; shared since UX1c.
String pdfText(Uint8List bytes) {
  final raw = latin1.decode(bytes);
  final words = <String>[];
  for (final m in RegExp(r'stream\r?\n').allMatches(raw)) {
    final end = raw.indexOf('endstream', m.end);
    if (end < 0) continue;
    final String content;
    try {
      content = latin1.decode(ZLibDecoder().convert(bytes.sublist(m.end, end)));
    } on FormatException {
      continue;
    }
    for (final t in RegExp(r'\(((?:\\.|[^\\)])*)\)').allMatches(content)) {
      words.add(t.group(1)!);
    }
  }
  return words.join(' ');
}

/// Each page's size in points (its /MediaBox), in order.
List<(double, double)> pdfPageSizes(Uint8List bytes) => [
      for (final m in RegExp(r'/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]').allMatches(latin1.decode(bytes)))
        (double.parse(m.group(1)!), double.parse(m.group(2)!)),
    ];

/// UX1c: a receipt PDF as the system print dialog gets it: it starts with
/// %PDF-, says each of [words], and is one page, 80 mm wide and as long as
/// the receipt when [roll], A4 otherwise.
void expectReceiptPdf(Uint8List bytes, {required List<String> words, required bool roll}) {
  expect(String.fromCharCodes(bytes.take(5)), '%PDF-');
  final text = pdfText(bytes);
  for (final c in words) {
    expect(text, contains(c));
  }
  final sizes = pdfPageSizes(bytes);
  expect(sizes, hasLength(1));
  if (roll) {
    expect(sizes.single.$1, closeTo(PdfPageFormat.roll80.width, 0.1), reason: '80 mm wide');
    expect(sizes.single.$2, lessThan(PdfPageFormat.a4.height), reason: 'as long as the receipt, not a page');
  } else {
    expect(sizes.single.$1, closeTo(PdfPageFormat.a4.width, 0.1));
    expect(sizes.single.$2, closeTo(PdfPageFormat.a4.height, 0.1));
  }
}
