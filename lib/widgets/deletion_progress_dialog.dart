import 'package:flutter/foundation.dart' show ValueListenable;
import 'package:flutter/material.dart';

import '../theme/app_dimens.dart';
import '../theme/app_text.dart';
import '../theme/theme_context.dart';

/// Runs [work] behind a progress dialog that can't be dismissed, and closes
/// the dialog when the work ends, whether it succeeded or threw (BE1b-3).
///
/// For a wipe or a facility delete, which the server does in pieces: [work]
/// gets a callback for the running total of records removed, shown through
/// [label]. Only the device that started the job shows it; nothing else in
/// the app changes while it runs.
///
/// [label] and the texts are passed in, so the operator console can pass its
/// English and everything else its translated text.
Future<T> runWithDeletionProgress<T>(
  BuildContext context, {
  required String title,
  required String Function(int removed) label,
  String? note,
  required Future<T> Function(void Function(int removed) onProgress) work,
}) async {
  final removed = ValueNotifier<int>(0);
  final navigator = Navigator.of(context, rootNavigator: true);
  showDialog<void>(
    context: context,
    useRootNavigator: true,
    barrierDismissible: false,
    builder: (_) => DeletionProgressDialog(title: title, removed: removed, label: label, note: note),
  );
  try {
    return await work((n) => removed.value = n);
  } finally {
    navigator.pop();
    removed.dispose();
  }
}

/// The dialog [runWithDeletionProgress] shows: a spinner and the running
/// total, with an optional note under it.
class DeletionProgressDialog extends StatelessWidget {
  const DeletionProgressDialog({super.key, required this.title, required this.removed, required this.label, this.note});

  final String title;
  final ValueListenable<int> removed;
  final String Function(int removed) label;
  final String? note;

  @override
  Widget build(BuildContext context) {
    return PopScope(
      canPop: false,
      child: AlertDialog(
        title: Text(title),
        content: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: AppSizes.dialogSm),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  SizedBox(
                    width: PhoneFormMetrics.spinnerSize,
                    height: PhoneFormMetrics.spinnerSize,
                    child: CircularProgressIndicator(strokeWidth: PhoneFormMetrics.spinnerStroke, color: context.colors.primary),
                  ),
                  const SizedBox(width: AppSpacing.s12),
                  Expanded(
                    child: ValueListenableBuilder<int>(
                      valueListenable: removed,
                      builder: (context, n, _) => Text(label(n)),
                    ),
                  ),
                ],
              ),
              if (note != null) ...[
                const SizedBox(height: AppSpacing.s12),
                Text(note!, style: TextStyle(fontSize: AppFontSize.f13, color: context.colors.textHint)),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
