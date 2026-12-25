# earth-signal-core

[English](README.md) | [日本語](README.ja.md)

災害・インフラ情報の基盤ライブラリです。イベント型、SQLite保存、深刻度判定、集約・重複判定、指紋・同一性判定を提供します。

## クイックスタート

```sh
npm install @atlas-earth-signal/earth-signal-core
```

```ts
import {parseConfig, Store} from '@atlas-earth-signal/earth-signal-core';

const config = parseConfig(process.env);
const store = new Store(config.dbPath, {
  incidentDedup: config.incidentDedup,
});
```

## 設定

`parseConfig` の既定値は安全側です。待ち受けはループバック（`127.0.0.1:8787`）、配信は dry-run、公開面の緊急地震速報は summary（表示項目のみ）、互換APIと Discord bot は無効です。環境変数の全一覧と既定値は `src/config.ts` が正本です。

## 開発・テスト

```sh
npm ci
npm run verify
```

Node.js 22 以上が必要です。

依存関係の更新・戻し手順は [docs/dependencies.ja.md](docs/dependencies.ja.md) を参照してください。

## ライセンス

MIT License（`LICENSE` 参照）。
