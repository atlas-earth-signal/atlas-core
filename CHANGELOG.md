# Changelog

## [Unreleased]

- ドキュメントを日本語正本へ統一した: `docs/dependencies.md` は日本語版を正本ファイル名、英語版を `.en.md` とし、言語切替・参照リンクを更新した（旧 `.ja.md` は廃止）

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
