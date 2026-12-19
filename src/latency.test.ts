/* ------------------
   配信時間の実測と停電市区町村差分の回帰テスト。
   ------------------ */
import {describe, test} from 'node:test';

import {expect} from 'expect';

import {Store} from './store.ts';

const T0 = new Date('2026-12-14T00:00:00.000Z');
const iso = (sec: number): string =>
  new Date(T0.getTime() + sec * 1000).toISOString();

describe('delivery latency samples', () => {
  test('records stages, marks compat send once, aggregates by kind', () => {
    const store = new Store(':memory:');
    try {
      for (const detectionSec of [10, 20, 30, 40, 100]) {
        store.recordLatencySample(
          {
            eventId: `ev-${detectionSec}`,
            sourceId: 'jma-xml',
            kind: 'warning',
            transition: 'new',
            sourceAt: iso(0),
            detectedAt: iso(detectionSec),
            decidedAt: iso(detectionSec + 1),
            compatSentAt: null,
          },
          T0,
        );
      }
      /*
       * ------------------
       * 送出時刻は最初の1回だけ保持する。
       * ------------------
       */
      store.markLatencyCompatSent('ev-10', 'new', new Date(iso(12)));
      store.markLatencyCompatSent('ev-10', 'new', new Date(iso(99)));
      /*
       * ------------------
       * 情報源時刻なし・未来・古すぎるものは除外して数える。
       * ------------------
       */
      store.recordLatencySample(
        {
          eventId: 'ev-none',
          sourceId: 'x',
          kind: 'warning',
          transition: 'new',
          sourceAt: null,
          detectedAt: iso(5),
          decidedAt: iso(6),
          compatSentAt: null,
        },
        T0,
      );
      store.recordLatencySample(
        {
          eventId: 'ev-future',
          sourceId: 'x',
          kind: 'warning',
          transition: 'new',
          sourceAt: iso(3600),
          detectedAt: iso(5),
          decidedAt: iso(6),
          compatSentAt: null,
        },
        T0,
      );
      const stats = store.latencyStats(iso(-60));
      expect(stats.kinds).toHaveLength(1);
      const warning = stats.kinds[0]!;
      expect(warning.kind).toBe('warning');
      expect(warning.samples).toBe(5);
      expect(warning.excluded).toBe(2);
      expect(warning.detection).toEqual({
        count: 5,
        medianSec: 30,
        p95Sec: 100,
        maxSec: 100,
      });
      expect(warning.decision.medianSec).toBe(31);
      expect(warning.compat).toEqual({
        count: 1,
        medianSec: 12,
        p95Sec: 12,
        maxSec: 12,
      });
    } finally {
      store.close();
    }
  });

  test('prune removes old latency samples with event retention', () => {
    const store = new Store(':memory:');
    try {
      store.recordLatencySample(
        {
          eventId: 'ev-old',
          sourceId: 'x',
          kind: 'quake',
          transition: 'new',
          sourceAt: iso(0),
          detectedAt: iso(5),
          decidedAt: iso(6),
          compatSentAt: null,
        },
        T0,
      );
      store.prune(1, 0, new Date(T0.getTime() + 2 * 86400_000));
      expect(store.latencyStats(iso(-60)).kinds).toEqual([]);
    } finally {
      store.close();
    }
  });
});

describe('power-outage previous households', () => {
  const input = (households: number) => ({
    sourceId: 'power-outage',
    externalId: 'power-tepco-13101',
    kind: 'power-outage' as const,
    title: `停電情報 東京電力 東京都千代田区 約${households}軒`,
    region: '東京都千代田区',
    occurredAt: iso(0),
    metadata: {
      company: 'tepco',
      prefecture: '東京都',
      prefectureCode: '13',
      municipality: '千代田区',
      households,
      scopeKey: 'tepco:13',
    },
  });

  test('keeps previous households across updates and unchanged polls', () => {
    const store = new Store(':memory:');
    try {
      const first = store.upsertEvent(input(100), T0);
      expect(first.transition).toBe('new');
      expect(first.event.metadata.previousHouseholds).toBeUndefined();

      const second = store.upsertEvent(
        input(150),
        new Date(T0.getTime() + 600_000),
      );
      expect(second.transition).toBe('updated');
      expect(second.event.metadata.previousHouseholds).toBe(100);
      expect(second.event.metadata.previousStatus).toBe('active');

      /* ------------------
         変化のない再ポーリングでは差分を持ち越し、
         updatedAtも進めない。
         ------------------ */
      const third = store.upsertEvent(
        input(150),
        new Date(T0.getTime() + 1200_000),
      );
      expect(third.transition).toBe('unchanged');
      expect(third.event.metadata.previousHouseholds).toBe(100);
      expect(third.event.updatedAt).toBe(second.event.updatedAt);

      /*
       * ------------------
       * 有効集合クローズ（復旧）でも前回戸数を残す。
       * ------------------
       */
      const closed = store.closeMissingActiveSetEvents({
        sourceId: 'power-outage',
        kinds: ['power-outage'],
        presentFingerprints: new Set(),
        scopes: ['tepco:13'],
        complete: false,
        closure: 'resolved',
        now: new Date(T0.getTime() + 1800_000),
      });
      expect(closed).toHaveLength(1);
      expect(closed[0]!.status).toBe('resolved');
      expect(closed[0]!.metadata.previousHouseholds).toBe(150);
      expect(closed[0]!.metadata.previousStatus).toBe('active');
    } finally {
      store.close();
    }
  });
});
