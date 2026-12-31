# Changelog

## [Unreleased]

### Changed

- 📌 READMEを日本語正本に統一した（日本語を `README.md`、英語を `README.en.md` とし、相互リンクと参照を更新）。

- Add Dependabot (weekly, minor/patch grouped) and a CI dependency
  audit (`npm audit --audit-level=high`) guarded by a lockfile-size
  check, plus dependency update/rollback docs. Override `tmp` to `^0.2.7` so the audit
  passes at the high severity level.
- Keep `longPeriodClass` across EEW series reports that do not carry it.
- Rank the internal-only bmkg route below every public route for
  incident representative selection, so an incident cannot vanish
  from the public surface.
- Fix the README usage example (`Store` / `parseConfig`).

## 0.1.0

- Initial release.
