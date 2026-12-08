import 'package:flutter/material.dart';

import '../../config/app_date_format.dart';
import '../../services/membership_service.dart';
import '../../theme/app_dimens.dart';
import '../../theme/app_text.dart';
import '../../theme/theme_context.dart';
import '../../ui/feedback/app_feedback.dart';
import '../../widgets/hover_elevate_card.dart';

/// BE1c-3: the free-trial limit, for a Platform Admin. One trial per email and
/// per phone number; the server keeps only keyed hashes of them, so this card
/// can answer "has this email or number had a trial?" for one typed in, and
/// list refused registrations by WHICH kind matched - never the values.
///
/// Look up: whether the typed email or number has had a trial.
/// Grant exception: one more trial for it, used up by the next registration.
/// Clear: forget it altogether (asks first).
///
/// English, like the rest of the operator console (spec 2.8).
class TrialLimitCard extends StatefulWidget {
  const TrialLimitCard({super.key, this.service});

  /// Tests pass a fake; null is the real one.
  final MembershipService? service;

  @override
  State<TrialLimitCard> createState() => _TrialLimitCardState();
}

class _TrialLimitCardState extends State<TrialLimitCard> {
  final TextEditingController _controller = TextEditingController();
  late final MembershipService _service = widget.service ?? MembershipService();
  bool _busy = false;
  String? _answer;
  List<Map<String, dynamic>>? _attempts;

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  /// The typed value as the server takes it: an email if it has an @.
  ({String? email, String? phone})? _typed() {
    final text = _controller.text.trim();
    if (text.isEmpty) {
      AppFeedback.warning('Type an email or a phone number first');
      return null;
    }
    return text.contains('@') ? (email: text, phone: null) : (email: null, phone: text);
  }

  Future<void> _run(String failure, Future<void> Function() action) async {
    setState(() => _busy = true);
    try {
      await action();
    } catch (e, st) {
      AppFeedback.error(failure, error: e, stackTrace: st);
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _lookUp() async {
    final typed = _typed();
    if (typed == null) return;
    await _run("Couldn't look it up", () async {
      final data = await _service.manageTrialKeys('lookup', email: typed.email, phone: typed.phone);
      final kind = typed.email != null ? 'email' : 'phone';
      final found = data[kind] is Map ? Map<String, dynamic>.from(data[kind] as Map) : const <String, dynamic>{};
      final what = kind == 'email' ? 'This email' : 'This phone number';
      final at = _date(found['at']);
      setState(() {
        if (found['used'] == true) {
          _answer = '$what has had a free trial${at != null ? ' (since $at)' : ''}.'
              '${found['exception'] == true ? ' An exception is waiting: it can have one more.' : ''}';
        } else if (found['exception'] == true) {
          _answer = '$what has an exception waiting.';
        } else {
          _answer = '$what has not had a free trial.';
        }
      });
    });
  }

  Future<void> _grant() async {
    final typed = _typed();
    if (typed == null) return;
    await _run("Couldn't grant the exception", () async {
      await _service.manageTrialKeys('grant', email: typed.email, phone: typed.phone);
      setState(() => _answer = 'Exception granted: one more free trial, used up by the next registration.');
      AppFeedback.success('Exception granted');
    });
  }

  Future<void> _clear() async {
    final typed = _typed();
    if (typed == null) return;
    final confirmed = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Clear this email or phone number?'),
        content: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: AppSizes.dialogSm),
          child: const Text('It is forgotten: it can then have another free trial, as if it had never registered.'),
        ),
        actions: [
          TextButton(onPressed: () => Navigator.pop(dialogContext, false), child: const Text('Cancel')),
          TextButton(onPressed: () => Navigator.pop(dialogContext, true), child: const Text('Clear')),
        ],
      ),
    );
    if (confirmed != true) return;
    await _run("Couldn't clear it", () async {
      await _service.manageTrialKeys('clear', email: typed.email, phone: typed.phone);
      setState(() => _answer = 'Cleared.');
      AppFeedback.success('Cleared');
    });
  }

  Future<void> _loadAttempts() async {
    await _run("Couldn't load the refused registrations", () async {
      final data = await _service.manageTrialKeys('attempts');
      final list = data['attempts'] is List ? data['attempts'] as List : const [];
      setState(() => _attempts = [for (final a in list) if (a is Map) Map<String, dynamic>.from(a)]);
    });
  }

  static String? _date(Object? iso) {
    final at = iso is String ? DateTime.tryParse(iso) : null;
    return at == null ? null : AppDateFormat.dateTime24.format(at.toLocal());
  }

  static String _matched(Map<String, dynamic> a) {
    final email = a['email'] == true;
    final phone = a['phone'] == true;
    if (email && phone) return 'email and phone matched';
    return email ? 'email matched' : 'phone matched';
  }

  @override
  Widget build(BuildContext context) {
    final attempts = _attempts;
    return HoverElevateCard(
      child: Padding(
        padding: const EdgeInsets.all(AppSpacing.s14),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Icon(Icons.verified_user_outlined, color: context.colors.primary, size: AppIconSize.i20),
                const SizedBox(width: AppSpacing.s8),
                const Expanded(
                  child: Text('Free Trial Limit', style: TextStyle(fontWeight: AppFontWeight.bold, fontSize: AppFontSize.f15)),
                ),
              ],
            ),
            const SizedBox(height: AppSpacing.s4),
            Text(
              'One free trial per email and per phone number. Only a code made from each is kept, '
              'so type one in to look it up.',
              style: TextStyle(fontSize: AppFontSize.f12, color: context.colors.textMuted),
            ),
            const SizedBox(height: AppSpacing.s12),
            TextField(
              key: const ValueKey('trial-limit-input'),
              controller: _controller,
              enabled: !_busy,
              decoration: const InputDecoration(border: OutlineInputBorder(), isDense: true, labelText: 'Email or phone number'),
            ),
            const SizedBox(height: AppSpacing.s8),
            Wrap(
              spacing: AppSpacing.s8,
              runSpacing: AppSpacing.s8,
              children: [
                OutlinedButton(onPressed: _busy ? null : _lookUp, child: const Text('Look up')),
                OutlinedButton(onPressed: _busy ? null : _grant, child: const Text('Grant exception')),
                OutlinedButton(onPressed: _busy ? null : _clear, child: const Text('Clear')),
                TextButton(onPressed: _busy ? null : _loadAttempts, child: const Text('Trial attempts')),
              ],
            ),
            if (_answer != null) ...[
              const SizedBox(height: AppSpacing.s8),
              Text(_answer!, key: const ValueKey('trial-limit-answer'), style: const TextStyle(fontSize: AppFontSize.f13)),
            ],
            if (attempts != null) ...[
              const SizedBox(height: AppSpacing.s12),
              const Text('Refused registrations (latest first)', style: TextStyle(fontWeight: AppFontWeight.bold, fontSize: AppFontSize.f13)),
              const SizedBox(height: AppSpacing.s4),
              if (attempts.isEmpty)
                Text('None.', style: TextStyle(fontSize: AppFontSize.f12, color: context.colors.textMuted))
              else
                for (final a in attempts)
                  Padding(
                    padding: const EdgeInsets.symmetric(vertical: AppSpacing.s2),
                    child: Text('${_date(a['at']) ?? '-'}: ${_matched(a)}', style: const TextStyle(fontSize: AppFontSize.f12)),
                  ),
            ],
          ],
        ),
      ),
    );
  }
}
