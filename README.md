# earth-signal-core

災害・インフラ情報の基盤ライブラリです。イベント型、SQLite保存、
深刻度判定、集約・重複判定、指紋・同一性判定を提供します。

## 使い方

```sh
npm install @atlas-earth-signal/earth-signal-core
```

```ts
import {createStore} from '@atlas-earth-signal/earth-signal-core';
```

## 開発

```sh
npm ci
npm run verify
```

Node.js 22 以上が必要です。ライセンスは MIT です。
