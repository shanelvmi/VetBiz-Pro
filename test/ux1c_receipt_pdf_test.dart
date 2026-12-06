// UX1c: the receipt PDFs the system print dialog is given on the web and
// desktop. The 80 mm roll (PdfPageFormat.roll80) has the A4 receipt's fields
// and English wording in one column, on one page as long as the receipt;
// the transaction roll has the Bluetooth transaction receipt's lines. The
// text is real (searchable), so it is read back here.
import 'package:flutter_test/flutter_test.dart';
import 'package:vetbiz_pro/config/money.dart';
import 'package:vetbiz_pro/models/sale.dart';
import 'package:vetbiz_pro/models/service.dart';
import 'package:vetbiz_pro/models/transaction.dart';
import 'package:vetbiz_pro/services/receipt_pdf_service.dart';

import 'helpers/pdf_text.dart';

final _sale = Sale(
  id: 'sale-roll-1',
  clientName: 'Amina Juma',
  timestamp: DateTime(2026, 12, 1, 9),
  updatedAt: DateTime(2026, 12, 1, 9),
  items: [
    SaleItem(productId: 'p1', name: 'Albendazole', quantity: 2, unitPrice: 22500, unit: 'pcs', discount: 1000, category: 'Dewormers'),
  ],
  totalAmount: 44000,
  totalPaid: 20000,
  facilityId: 'f1',
  soldById: 'u1',
  soldByName: 'Asha',
  receiptNumber: 1042,
);

final _service = Service(
  id: 'service-roll-1',
  category: 'Consultation',
  name: 'Farm visit',
  description: '',
  clientName: 'Baraka Mushi',
  totalAmount: 15000,
  totalPaid: 15000,
  serviceDate: DateTime(2026, 12, 1, 9),
  providedByName: 'Asha',
  receiptNumber: 77,
  itemsUsed: const [
    {'itemName': 'Oxytetracycline', 'price': 5000},
  ],
);

final _tx = TransactionModel(
  id: 'tx-roll-1',
  date: DateTime(2026, 12, 1, 9),
  description: 'Rent for December',
  amount: 150000,
  type: 'expense',
  category: 'Rent',
  recordedBy: 'Asha',
  paymentMethod: 'cash',
  receiptNumber: 12,
);

const _facility = {'name': 'Kilimo Agrovet', 'phone': '0712 345 678', 'tagline': 'Healthy herds', 'tin': '123-456-789'};

void main() {
  group('the receipt PDFs', () {
    test('sale: the 80 mm roll and A4 say the same, in English', () async {
      final words = ['Sale Receipt', 'Receipt #', '1042', 'Amina Juma', 'Albendazole', 'Dewormers', 'Subtotal', 'Discount', 'TOTAL',
          Money.format(44000), Money.format(20000), Money.format(24000), 'Partially Paid', 'Kilimo Agrovet', 'Healthy herds', 'TIN: 123-456-789'];
      expectReceiptPdf(await ReceiptPdfService.saleBytesFor(_sale, _facility, roll: true), words: words, roll: true);
      expectReceiptPdf(await ReceiptPdfService.saleBytesFor(_sale, _facility), words: words, roll: false);
    });

    test('service: the 80 mm roll and A4 say the same', () async {
      final words = ['Service Receipt', '77', 'Baraka Mushi', 'Provided By', 'Asha', 'Farm visit', 'Oxytetracycline', Money.format(15000), 'Paid in Full'];
      expectReceiptPdf(await ReceiptPdfService.serviceBytesFor(_service, _facility, roll: true), words: words, roll: true);
      expectReceiptPdf(await ReceiptPdfService.serviceBytesFor(_service, _facility), words: words, roll: false);
    });

    test('transaction: the 80 mm roll has the Bluetooth receipt\'s lines', () async {
      expectReceiptPdf(await ReceiptPdfService.transactionRollBytes(_tx),
          words: ['Transaction Receipt', 'Ref: EXP-000012', 'Rent for December', 'Category: Rent', 'Recorded by: Asha', 'Expense',
              Money.format(150000), 'Thank you for your business!'],
          roll: true);
      expect(ReceiptPdfService.transactionRef(_tx), 'EXP-000012');
    });

    test('a long sale is one roll page that grows with it', () async {
      final many = Sale(
        id: 'sale-roll-2',
        timestamp: DateTime(2026, 12, 1, 9),
        updatedAt: DateTime(2026, 12, 1, 9),
        items: [for (var i = 0; i < 12; i++) SaleItem(productId: 'p$i', name: 'Item $i', quantity: 1, unitPrice: 1000, unit: 'pcs')],
        totalAmount: 12000,
        totalPaid: 12000,
        facilityId: 'f1',
        soldById: 'u1',
        soldByName: 'Asha',
        receiptNumber: 1043,
      );
      final short = pdfPageSizes(await ReceiptPdfService.saleBytesFor(_sale, _facility, roll: true)).single.$2;
      final long = pdfPageSizes(await ReceiptPdfService.saleBytesFor(many, _facility, roll: true)).single.$2;
      expect(long, greaterThan(short));
    });
  });
}
