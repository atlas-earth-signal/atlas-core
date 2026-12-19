import {describe, test} from 'node:test';

import {expect} from 'expect';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {
  canonicalKind,
  KINDS,
  magnitudeTypeOf,
  reviewStatusOf,
  valueStatusNoteJa,
} from './types.ts';
import {inferSeverity} from './severity.ts';
import {fingerprint, contentHash} from './fingerprint.ts';
import {decideTransition} from './lifecycle.ts';
import {parseConfig, ConfigError} from './config.ts';
import {Store} from './store.ts';
import {SqliteDatabase} from './sqlite.ts';
import type {EventInput} from './types.ts';

const base: EventInput = {
  sourceId: 'usgs',
  externalId: 'e1',
  kind: 'quake',
  title: 'M6.0 somewhere',
  region: 'somewhere',
  magnitude: 6.0,
  occurredAt: '2026-12-12T00:00:00Z',
};

describe('kinds', () => {
  test('34 canonical kinds, earthquake alias maps to quake', () => {
    expect(KINDS.length).toBe(34);
    expect(canonicalKind('earthquake')).toBe('quake');
    expect(canonicalKind('quake')).toBe('quake');
    expect(canonicalKind('nonsense')).toBeNull();
  });
});

describe('severity', () => {
  test('magnitude bands for quakes', () => {
    expect(inferSeverity({...base, magnitude: 7.2})).toBe('critical');
    expect(inferSeverity({...base, magnitude: 6.0})).toBe('high');
    expect(inferSeverity({...base, magnitude: 5.0})).toBe('medium');
    expect(inferSeverity({...base, magnitude: 4.5})).toBe('low');
    expect(inferSeverity({...base, magnitude: 3.0})).toBe('info');
  });
  test('headline-only quake without magnitude or scale stays low', () => {
    expect(
      inferSeverity({
        sourceId: 'jma-xml',
        kind: 'quake',
        title: '震源・震度情報',
        magnitude: null,
      }),
    ).toBe('low');
    expect(
      inferSeverity({
        sourceId: 'p2p',
        kind: 'quake',
        title: '地震情報',
        magnitude: null,
        metadata: {maxScale: 50},
      }),
    ).toBe('high');
  });
  test('tsunami severity follows its grade, heat follows special alert', () => {
    const tsunami = (over: Record<string, unknown>) =>
      inferSeverity({
        sourceId: 'dmdss',
        kind: 'tsunami',
        title: '津波警報・注意報・予報',
        ...over,
      } as never);
    expect(tsunami({metadata: {tsunamiStatus: 'non-effective'}})).toBe('low');
    expect(tsunami({metadata: {tsunamiStatus: 'checking'}})).toBe('medium');
    expect(tsunami({metadata: {tsunamiStatus: 'watch'}})).toBe('high');
    expect(tsunami({metadata: {tsunamiStatus: 'none'}})).toBe('info');
    expect(tsunami({title: '大津波警報'})).toBe('critical');
    expect(
      inferSeverity({
        sourceId: 'jma-xml',
        kind: 'heat',
        title: '福岡県熱中症特別警戒アラート',
      }),
    ).toBe('medium');
    expect(
      inferSeverity({
        sourceId: 'jma-xml',
        kind: 'heat',
        title: '福岡県熱中症警戒アラート',
      }),
    ).toBe('low');
  });
  test('eew, special warning, and outage severity are staged', () => {
    const eew = (metadata: Record<string, unknown>, magnitude?: number) =>
      inferSeverity({
        sourceId: 'dmdss',
        kind: 'eew',
        title: '緊急地震速報',
        magnitude: magnitude ?? null,
        metadata,
      } as never);
    expect(eew({isCancel: true, isWarn: true, estScale: 55})).toBe('info');
    expect(eew({isWarn: true, estScale: 55})).toBe('high');
    expect(eew({isWarn: true, estScale: 60})).toBe('critical');
    expect(eew({isWarn: false, estScale: 45})).toBe('medium');
    expect(eew({isWarn: false, estScale: 40})).toBe('low');
    expect(eew({}, 7.2)).toBe('critical');
    expect(eew({})).toBe('high');
    expect(
      inferSeverity({
        sourceId: 'jma-xml',
        kind: 'warning',
        title: '大雨特別警報',
        body: '特別警報を発表しました。',
      }),
    ).toBe('critical');
    expect(
      inferSeverity({
        sourceId: 'jma-xml',
        kind: 'warning',
        title: '大雨警報',
        body: '警報を発表しました。',
      }),
    ).toBe('medium');
    const outage = (households: number) =>
      inferSeverity({
        sourceId: 'power-outage',
        kind: 'power-outage',
        title: '停電情報',
        metadata: {households},
      } as never);
    expect(outage(150_000)).toBe('high');
    expect(outage(12_000)).toBe('medium');
    expect(outage(300)).toBe('low');
  });
  test('explicit severity wins; forecast stays info', () => {
    expect(inferSeverity({...base, severity: 'low'})).toBe('low');
    expect(inferSeverity({sourceId: 'jma', kind: 'forecast', title: 'x'})).toBe(
      'info',
    );
    expect(inferSeverity({sourceId: 'x', kind: 'eew', title: 'x'})).toBe(
      'high',
    );
  });
});

describe('fingerprint / lifecycle', () => {
  test('same external id deduplicates; content change is an update', () => {
    expect(fingerprint(base)).toBe(fingerprint({...base, title: 'changed'}));
    expect(contentHash(base)).not.toBe(
      contentHash({...base, title: 'changed'}),
    );
    expect(decideTransition(null, base, 'h')).toBe('new');
    expect(
      decideTransition({status: 'active', contentHash: 'h'}, base, 'h'),
    ).toBe('unchanged');
    expect(
      decideTransition({status: 'active', contentHash: 'h'}, base, 'h2'),
    ).toBe('updated');
    expect(
      decideTransition(
        {status: 'active', contentHash: 'h'},
        {...base, state: 'resolved'},
        'h2',
      ),
    ).toBe('recovered');
    expect(
      decideTransition({status: 'resolved', contentHash: 'h'}, base, 'h'),
    ).toBe('new');
  });
  test('review status change is an update; first appearance is not', () => {
    const prev = {
      status: 'active' as const,
      contentHash: 'h',
      metadata: {reviewStatus: 'preliminary'},
    };
    const reviewed = {...base, metadata: {reviewStatus: 'reviewed'}};
    expect(decideTransition(prev, reviewed, 'h')).toBe('updated');
    expect(
      decideTransition(
        {status: 'active', contentHash: 'h', metadata: {}},
        reviewed,
        'h',
      ),
    ).toBe('unchanged');
    expect(
      decideTransition(
        prev,
        {...base, metadata: {reviewStatus: 'preliminary'}},
        'h',
      ),
    ).toBe('unchanged');
    // ------------------
    // 値の変更は既にコンテンツハッシュに含まれる。
    // ------------------
    expect(contentHash(base)).not.toBe(contentHash({...base, magnitude: 6.1}));
  });
  test('review status helpers never guess', () => {
    expect(reviewStatusOf({reviewStatus: 'reviewed'})).toBe('reviewed');
    expect(reviewStatusOf({reviewStatus: 'whatever'})).toBeNull();
    expect(reviewStatusOf(null)).toBeNull();
    expect(magnitudeTypeOf({magType: 'mb'})).toBe('mb');
    expect(magnitudeTypeOf({magType: 'not a scale at all'})).toBeNull();
    expect(valueStatusNoteJa('quake', {reviewStatus: 'reviewed'})).toContain(
      '精査値',
    );
    expect(valueStatusNoteJa('quake', {})).not.toContain('速報値');
    expect(valueStatusNoteJa('warning', {reviewStatus: 'reviewed'})).toBeNull();
  });
});

describe('config', () => {
  test('safe defaults', () => {
    const cfg = parseConfig({});
    expect(cfg.host).toBe('127.0.0.1');
    expect(cfg.deliveryMode).toBe('dry-run');
    expect(cfg.adminToken).toBeNull();
  });
  test('non-loopback without token fails fast', () => {
    expect(() => parseConfig({ATLAS_HOST: '0.0.0.0'})).toThrow(ConfigError);
    expect(
      parseConfig({ATLAS_HOST: '0.0.0.0', ATLAS_ADMIN_TOKEN: 'x'.repeat(20)})
        .host,
    ).toBe('0.0.0.0');
  });
  test('map tile settings default to GSI pale and validate', () => {
    const cfg = parseConfig({});
    expect(cfg.mapTilesEnabled).toBe(true);
    expect(cfg.mapTileLayer).toBe('gsi-pale');
    expect(parseConfig({ATLAS_MAP_TILES: 'off'}).mapTilesEnabled).toBe(false);
    expect(parseConfig({ATLAS_MAP_TILE_LAYER: 'osm'}).mapTileLayer).toBe('osm');
    expect(() => parseConfig({ATLAS_MAP_TILES: 'maybe'})).toThrow(
      /ATLAS_MAP_TILES/,
    );
    expect(() => parseConfig({ATLAS_MAP_TILE_LAYER: 'google'})).toThrow(
      /ATLAS_MAP_TILE_LAYER/,
    );
    expect(() => parseConfig({ATLAS_MAP_TILE_LAYER: 'custom'})).toThrow(
      /ATLAS_MAP_TILE_URL/,
    );
    // ------------------
    // 公開面ポリシーの既定値は安全: CORSなし、EEWはsummary。
    // ------------------
    expect(cfg.corsOrigins).toEqual([]);
    expect(cfg.publicEew).toBe('summary');
    expect(cfg.publicSources).toEqual([]);
    expect(
      parseConfig({ATLAS_CORS_ORIGINS: 'https://example.com'}).corsOrigins,
    ).toEqual(['https://example.com']);
    expect(() => parseConfig({ATLAS_CORS_ORIGINS: '*'})).toThrow(
      /ATLAS_CORS_ORIGINS/,
    );
    expect(() =>
      parseConfig({ATLAS_CORS_ORIGINS: 'https://example.com/path'}),
    ).toThrow(/ATLAS_CORS_ORIGINS/);
    expect(() => parseConfig({ATLAS_PUBLIC_EEW: 'everything'})).toThrow(
      /ATLAS_PUBLIC_EEW/,
    );
    expect(() =>
      parseConfig({
        ATLAS_PUBLIC_SOURCES: 'bmkg',
        ATLAS_INTERNAL_SOURCES: 'bmkg',
      }),
    ).toThrow(/both/);
    expect(() =>
      parseConfig({
        ATLAS_MAP_TILE_LAYER: 'custom',
        ATLAS_MAP_TILE_URL: 'https://tiles.example.test/{z}/{x}.png',
      }),
    ).toThrow(/ATLAS_MAP_TILE_URL/);
    const custom = parseConfig({
      ATLAS_MAP_TILE_LAYER: 'custom',
      ATLAS_MAP_TILE_URL: 'https://tiles.example.test/{z}/{x}/{y}.png',
      ATLAS_MAP_TILE_ATTRIBUTION: 'Example Tiles',
    });
    expect(custom.mapTileUrl).toContain('{z}');
    expect(custom.mapTileAttribution).toBe('Example Tiles');
  });
  test('live delivery requires a destination; bad values are collected', () => {
    expect(() => parseConfig({ATLAS_DELIVERY_MODE: 'live'})).toThrow(
      ConfigError,
    );
    expect(() =>
      parseConfig({ATLAS_PORT: 'abc', ATLAS_DELIVERY_MIN_SEVERITY: 'huge'}),
    ).toThrow(/ATLAS_PORT/);
  });
});

describe('store', () => {
  test('upsert transitions, listing, expiry, prune', () => {
    const store = new Store(':memory:');
    const t0 = new Date('2026-12-12T00:00:00Z');
    expect(store.upsertEvent(base, t0).transition).toBe('new');
    expect(store.upsertEvent(base, t0).transition).toBe('unchanged');
    expect(
      store.upsertEvent({...base, title: 'M6.1 somewhere', magnitude: 6.1}, t0)
        .transition,
    ).toBe('updated');
    expect(store.listEvents({kind: 'quake'}).length).toBe(1);
    expect(store.listEvents({severity: 'high'}).length).toBe(1);
    expect(store.upsertEvent({...base, state: 'resolved'}, t0).transition).toBe(
      'recovered',
    );
    const pruned = store.prune(90, 30, new Date('2027-06-01T00:00:00Z'));
    expect(pruned.events).toBe(1);
    store.close();
  });
  test('raw payloads dedupe identical bodies and cap per source', () => {
    /* ------------------
       同一本文の再取得は行を増やさず、件数上限ではソースごとに
       最新分だけが残ること（大きな一覧の高頻度取得対策）。
       ------------------ */
    const store = new Store(':memory:');
    const t0 = new Date('2026-12-12T00:00:00Z');
    const at = (min: number) => new Date(t0.getTime() + min * 60_000);
    const id1 = store.saveRawPayload('src-a', 'same', null, at(0));
    const id2 = store.saveRawPayload('src-a', 'same', null, at(1));
    expect(id2).toBe(id1);
    expect(store.listRawPayloads({sourceId: 'src-a'}).total).toBe(1);
    store.saveRawPayload('src-a', 'v2', null, at(2));
    store.saveRawPayload('src-a', 'v3', null, at(3));
    store.saveRawPayload('src-b', 'other', null, at(3));
    const pruned = store.prune(0, 0, at(4), 2);
    expect(pruned.raw).toBe(1);
    const kept = store.listRawPayloads({sourceId: 'src-a'});
    expect(kept.total).toBe(2);
    expect(store.getRawPayload(kept.items[0]!.id)?.body).toBe('v3');
    expect(store.listRawPayloads({sourceId: 'src-b'}).total).toBe(1);
    store.close();
  });
  test('unchanged re-poll does not advance updatedAt', () => {
    // ----------------------------------------------------------
    // スナップショット種別（river 全観測所など）の無変更再取得で
    // updatedAt が進むと、since カーソルと counts 突き合わせが
    // 汚れる。lastSeenAt だけが進むこと。
    // ----------------------------------------------------------
    const store = new Store(':memory:');
    const t0 = new Date('2026-12-12T00:00:00Z');
    const t1 = new Date('2026-12-12T00:50:00Z');
    const first = store.upsertEvent(base, t0).event;
    const again = store.upsertEvent(base, t1);
    expect(again.transition).toBe('unchanged');
    expect(again.event.updatedAt).toBe(first.updatedAt);
    expect(again.event.lastSeenAt).toBe(t1.toISOString());
    store.close();
  });
  test('warning re-issue with same content is unchanged; real change updates', () => {
    // --------------------------------------------------------------
    // 警報は区域系列の現在状態。発表時刻と電文URLだけが進んだ
    // 再発表では遷移も updatedAt 進行も起こさず、現象・本文の
    // 実変更で updated、全解除で recovered になること。
    // --------------------------------------------------------------
    const store = new Store(':memory:');
    const t0 = new Date('2026-12-12T00:00:00Z');
    const t1 = new Date('2026-12-12T02:00:00Z');
    const t2 = new Date('2026-12-12T04:00:00Z');
    const warning: EventInput = {
      sourceId: 'jma-xml',
      externalId: 'jma-xml:VPWW53:170000',
      kind: 'warning',
      title: '石川県気象警報・注意報',
      body: '発表中: 波浪注意報',
      region: '石川県',
      severity: 'low',
      state: 'active',
      occurredAt: '2026-12-12T00:00:00Z',
      metadata: {
        feed: 'extra',
        telegramUrl: 'https://example.invalid/a.xml',
        sourceUpdatedAt: '2026-12-12T00:00:00Z',
        phenomena: ['波浪注意報'],
      },
    };
    const first = store.upsertEvent(warning, t0);
    expect(first.transition).toBe('new');
    const reissued = store.upsertEvent(
      {
        ...warning,
        occurredAt: '2026-12-12T02:00:00Z',
        metadata: {
          feed: 'extra',
          telegramUrl: 'https://example.invalid/b.xml',
          sourceUpdatedAt: '2026-12-12T02:00:00Z',
          phenomena: ['波浪注意報'],
        },
      },
      t1,
    );
    expect(reissued.transition).toBe('unchanged');
    expect(reissued.event.updatedAt).toBe(first.event.updatedAt);
    expect(reissued.event.occurredAt).toBe('2026-12-12T02:00:00Z');
    expect(reissued.event.lastSeenAt).toBe(t1.toISOString());
    const changed = store.upsertEvent(
      {
        ...warning,
        body: '発表中: 強風注意報・波浪注意報',
        occurredAt: '2026-12-12T03:00:00Z',
        metadata: {
          ...warning.metadata,
          phenomena: ['強風注意報', '波浪注意報'],
        },
      },
      t2,
    );
    expect(changed.transition).toBe('updated');
    expect(changed.event.updatedAt).toBe(t2.toISOString());
    const cleared = store.upsertEvent(
      {
        ...warning,
        body: '注意報を解除します。',
        state: 'resolved',
        occurredAt: '2026-12-12T04:30:00Z',
        metadata: {...warning.metadata, phenomena: []},
      },
      t2,
    );
    expect(cleared.transition).toBe('recovered');
    expect(cleared.event.status).toBe('resolved');
    store.close();
  });
  test('reclassification updates kind on upsert', () => {
    // --------------------------------------------------------------
    // 降灰予報はかつてquakeとして保存された。アダプタが分類を修正したら
    // 保存済み種別も追随しなければならない（同一externalId）。
    // --------------------------------------------------------------
    const store = new Store(':memory:');
    const t0 = new Date('2026-12-12T00:00:00Z');
    store.upsertEvent({...base, kind: 'quake', title: '降灰予報（定時）'}, t0);
    const {event} = store.upsertEvent(
      {...base, kind: 'volcano', title: '降灰予報（定時） 桜島'},
      t0,
    );
    expect(event.kind).toBe('volcano');
    expect(store.listEvents({kind: 'quake'}).length).toBe(0);
    store.close();
  });
  test('expiry by expiresAt', () => {
    const store = new Store(':memory:');
    store.upsertEvent(
      {...base, expiresAt: '2026-12-12T01:00:00Z'},
      new Date('2026-12-12T00:00:00Z'),
    );
    expect(store.expireEvents(new Date('2026-12-12T00:30:00Z')).length).toBe(0);
    expect(store.expireEvents(new Date('2026-12-12T02:00:00Z')).length).toBe(1);
    store.close();
  });
  test('source state round-trip and delivery queue', () => {
    const store = new Store(':memory:');
    expect(store.getSourceState('usgs').health).toBe('unknown');
    store.saveSourceState({
      ...store.getSourceState('usgs'),
      health: 'ok',
      lastItemCount: 3,
    });
    expect(store.getSourceState('usgs').lastItemCount).toBe(3);
    const {event} = store.upsertEvent(base);
    const job = store.enqueueDelivery({
      eventId: event.id,
      channel: 'webhook',
      transition: 'new',
      payload: '{}',
      nextAttemptAt: new Date(0).toISOString(),
    });
    expect(store.dueDeliveries().length).toBe(1);
    store.updateDelivery(job.id, {
      status: 'dry-run',
      sentAt: new Date().toISOString(),
    });
    expect(store.dueDeliveries().length).toBe(0);
    expect(store.lastDeliveryAt(event.id, 'webhook')).not.toBeNull();
    store.close();
  });
});

describe('store migrations', () => {
  test('v7 rewrites NUL-separated digest bucket keys', () => {
    /* ------------------
       NUL区切りのバケットキーは Node 22 の node:sqlite 読み戻しで
       切り捨てられるため、再オープン時のマイグレーションで
       '|' 区切りへ書き換わること（初回同期バケット含む）。
       ------------------ */
    const dir = mkdtempSync(join(tmpdir(), 'atlas-migration-'));
    const path = join(dir, 'atlas.db');
    try {
      new Store(path).close();
      const raw = new SqliteDatabase(path);
      const insert =
        'INSERT INTO delivery_digest_items (id, bucket_key, source_id,' +
        ' kind, event_id, transition, severity, title, region,' +
        ' occurred_at, initial_sync, offset_at, carried_count, status,' +
        ' window_ends_at, digest_job_id, created_at) VALUES' +
        " (?, ?, ?, ?, 'ev', 'new', 'medium', '題', NULL, NULL, ?, NULL," +
        " 0, 'pending', '2026-12-12T00:01:00.000Z', NULL," +
        " '2026-12-12T00:00:00.000Z')";
      raw
        .query(insert)
        .run(
          'd1',
          'mlit-road\u0000road-closure',
          'mlit-road',
          'road-closure',
          0,
        );
      raw.query(insert).run('d2', 'jma\u0000__initial__', 'jma', 'quake', 1);
      /*
       * ------------------
       * v7以降を巻き戻す。v8の表も落として再適用可能にする。
       * ------------------
       */
      raw.exec('DROP TABLE IF EXISTS delivery_latency_samples');
      raw.exec('DELETE FROM schema_migrations WHERE version >= 7');
      raw.close();
      const store = new Store(path);
      const keys = store
        .pendingDigestItems()
        .map(item => item.bucketKey)
        .sort();
      expect(keys).toEqual(['jma|__initial__', 'mlit-road|road-closure']);
      expect(
        store.dueDigestBuckets(new Date('2026-12-12T00:01:00.000Z')),
      ).toEqual(expect.arrayContaining(keys));
      store.close();
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });
});

describe('config RBAC + approval', () => {
  test('role tokens: defaults null, parsed when set', () => {
    const cfg = parseConfig({});
    expect(cfg.operatorToken).toBeNull();
    expect(cfg.viewerToken).toBeNull();
    expect(cfg.approvalKinds).toEqual([]);
    expect(cfg.approvalMinSeverity).toBeNull();
    expect(cfg.approvalTtlSec).toBe(86400);
    const set = parseConfig({
      ATLAS_ADMIN_TOKEN: 'a'.repeat(16),
      ATLAS_OPERATOR_TOKEN: 'o'.repeat(16),
      ATLAS_VIEWER_TOKEN: 'v'.repeat(16),
    });
    expect(set.operatorToken).toBe('o'.repeat(16));
    expect(set.viewerToken).toBe('v'.repeat(16));
  });
  test('short or duplicate role tokens fail fast', () => {
    expect(() => parseConfig({ATLAS_OPERATOR_TOKEN: 'short'})).toThrow(
      /ATLAS_OPERATOR_TOKEN/,
    );
    expect(() => parseConfig({ATLAS_VIEWER_TOKEN: 'short'})).toThrow(
      /ATLAS_VIEWER_TOKEN/,
    );
    expect(() =>
      parseConfig({
        ATLAS_ADMIN_TOKEN: 'x'.repeat(20),
        ATLAS_VIEWER_TOKEN: 'x'.repeat(20),
      }),
    ).toThrow(/distinct/);
    expect(() =>
      parseConfig({
        ATLAS_OPERATOR_TOKEN: 'y'.repeat(20),
        ATLAS_VIEWER_TOKEN: 'y'.repeat(20),
      }),
    ).toThrow(/distinct/);
  });
  test('non-loopback still requires the admin token specifically', () => {
    expect(() =>
      parseConfig({
        ATLAS_HOST: '0.0.0.0',
        ATLAS_OPERATOR_TOKEN: 'o'.repeat(20),
      }),
    ).toThrow(/ATLAS_ADMIN_TOKEN is required/);
  });
  test('approval kinds/min-severity/ttl parsing and validation', () => {
    const cfg = parseConfig({
      ATLAS_APPROVAL_KINDS: 'quake, earthquake, tsunami,quake',
      ATLAS_APPROVAL_MIN_SEVERITY: 'high',
      ATLAS_APPROVAL_TTL_SEC: '0',
    });
    expect(cfg.approvalKinds).toEqual(['quake', 'tsunami']);
    expect(cfg.approvalMinSeverity).toBe('high');
    expect(cfg.approvalTtlSec).toBe(0);
    expect(() => parseConfig({ATLAS_APPROVAL_KINDS: 'nope'})).toThrow(
      /ATLAS_APPROVAL_KINDS/,
    );
    expect(() => parseConfig({ATLAS_APPROVAL_MIN_SEVERITY: 'huge'})).toThrow(
      /ATLAS_APPROVAL_MIN_SEVERITY/,
    );
    expect(() => parseConfig({ATLAS_APPROVAL_TTL_SEC: '-1'})).toThrow(
      /ATLAS_APPROVAL_TTL_SEC/,
    );
  });
});

describe('store archive search', () => {
  test('filters, period on occurred_at fallback, q with LIKE escaping', () => {
    const store = new Store(':memory:');
    const t0 = new Date('2026-12-01T00:00:00Z');
    store.upsertEvent(
      {
        ...base,
        externalId: 'a1',
        title: 'M6.0 100%_match',
        body: 'body text',
        occurredAt: '2026-12-10T00:00:00Z',
      },
      t0,
    );
    store.upsertEvent(
      {
        ...base,
        externalId: 'a2',
        title: 'M5.0 other',
        region: 'elsewhere',
        magnitude: 5.0,
        occurredAt: null,
      },
      new Date('2026-12-11T00:00:00Z'),
    );
    store.upsertEvent(
      {
        sourceId: 'dummy',
        externalId: 'd1',
        kind: 'forecast',
        title: 'internal 100%_match',
      },
      t0,
    );

    expect(store.searchArchive({}).total).toBe(3);
    expect(store.searchArchive({excludeSourceIds: ['dummy']}).total).toBe(2);
    // ------------------
    // %と_はリテラル
    // ------------------
    expect(store.searchArchive({q: '100%_match'}).total).toBe(2);
    expect(store.searchArchive({q: '100Xmatch'}).total).toBe(0);
    expect(store.searchArchive({q: 'body text'}).total).toBe(1);
    // ------------------
    // 地域
    // ------------------
    expect(store.searchArchive({q: 'elsewhere'}).total).toBe(1);
    expect(store.searchArchive({kind: 'quake', severity: 'high'}).total).toBe(
      1,
    );
    expect(
      store.searchArchive({sourceId: 'usgs', status: 'active'}).total,
    ).toBe(2);
    // ------------------
    // a1はoccurred_at、a2はlast_seen_atフォールバックによる
    // ------------------
    expect(
      store
        .searchArchive({
          from: '2026-12-10T12:00:00Z',
          to: '2026-12-12T00:00:00Z',
        })
        .items.map(e => e.externalId),
    ).toEqual(['a2']);
    const page = store.searchArchive({limit: 1, offset: 1});
    expect(page.total).toBe(3);
    expect(page.items.length).toBe(1);
    store.close();
  });

  test('offset timestamps are stored canonical and legacy rows still search by real time', () => {
    const dir = mkdtempSync(join(tmpdir(), 'atlas-archive-'));
    const dbPath = join(dir, 'atlas.db');
    try {
      const store = new Store(dbPath);
      const {event} = store.upsertEvent(
        {
          sourceId: 'p2p',
          externalId: 'p1',
          kind: 'quake',
          title: '地震情報',
          occurredAt: '2026-12-18T21:55:00+09:00',
          metadata: {sourceUpdatedAt: '2026-12-18T21:57:52+09:00'},
        },
        new Date('2026-12-18T12:58:00Z'),
      );
      // ------------------
      // 保存境界で UTC 正規形へ寄せる。
      // ------------------
      expect(event.occurredAt).toBe('2026-12-18T12:55:00Z');
      expect(event.metadata.sourceUpdatedAt).toBe('2026-12-18T12:57:52Z');
      store.close();
      // ------------------
      // 既存行が +09:00 表記のまま保存した既存行を再現する。
      // 文字列比較のままだと21〜23時（JST）の検索から漏れ、
      // 23時以降の検索へ混入していた。
      // ------------------
      const raw = new SqliteDatabase(dbPath);
      raw
        .query("UPDATE events SET occurred_at = '2026-12-18T21:55:00+09:00'")
        .run();
      raw.close();
      const reopened = new Store(dbPath);
      expect(
        reopened.searchArchive({
          from: '2026-12-18T21:00:00+09:00',
          to: '2026-12-18T23:00:00+09:00',
        }).total,
      ).toBe(1);
      expect(
        reopened.searchArchive({
          from: '2026-12-18T23:00:00+09:00',
          to: '2026-12-19T12:00:00+09:00',
        }).total,
      ).toBe(0);
      reopened.close();
    } finally {
      rmSync(dir, {recursive: true, force: true});
    }
  });
});

describe('store approvals + raw payloads + decision callback', () => {
  test('approval lifecycle: dedupe pending, decide once, audit, expiry', () => {
    const store = new Store(':memory:');
    const t0 = new Date('2026-12-12T00:00:00Z');
    const {event} = store.upsertEvent(base, t0);
    const a1 = store.createApprovalRequest(
      {event, transition: 'new', initialSync: false, ttlSec: 3600},
      t0,
    );
    expect(a1.status).toBe('pending');
    expect(a1.expiresAt).toBe('2026-12-12T01:00:00.000Z');
    const refreshed = store.createApprovalRequest(
      {
        event: {...event, title: 'M6.1 updated'},
        transition: 'new',
        initialSync: false,
        ttlSec: 3600,
      },
      new Date('2026-12-12T00:10:00Z'),
    );
    expect(refreshed.id).toBe(a1.id);
    expect(refreshed.event.title).toBe('M6.1 updated');
    expect(store.listApprovals({status: 'pending'}).total).toBe(1);

    const decided = store.decideApproval(
      a1.id,
      'approved',
      'operator',
      'ok',
      t0,
    );
    expect(decided?.decidedByRole).toBe('operator');
    expect(decided?.decisionNote).toBe('ok');
    expect(
      store.decideApproval(a1.id, 'rejected', 'admin', null, t0),
    ).toBeNull();

    const a2 = store.createApprovalRequest(
      {event, transition: 'updated', initialSync: false, ttlSec: 60},
      t0,
    );
    expect(store.expireApprovals(new Date('2026-12-12T00:00:30Z'))).toEqual([]);
    const expired = store.expireApprovals(new Date('2026-12-12T00:02:00Z'));
    expect(expired.map(a => a.id)).toEqual([a2.id]);
    expect(store.getApproval(a2.id)?.status).toBe('expired');
    expect(store.getApproval(a2.id)?.decidedByRole).toBe('system');
    // ------------------
    // 失効した要求の決定は成功ではなく競合（null）である。
    // ------------------
    expect(
      store.decideApproval(
        a2.id,
        'approved',
        'admin',
        null,
        new Date('2026-12-12T00:03:00Z'),
      ),
    ).toBeNull();
    const decisions = store.listDecisions(10).map(d => d.decision);
    expect(decisions).toContain('approval-approved');
    expect(decisions).toContain('approval-expired');
    store.close();
  });
  test('ttl 0 means no expiry', () => {
    const store = new Store(':memory:');
    const {event} = store.upsertEvent(base);
    const a = store.createApprovalRequest({
      event,
      transition: 'new',
      initialSync: false,
      ttlSec: 0,
    });
    expect(a.expiresAt).toBeNull();
    expect(store.expireApprovals(new Date('2999-01-01T00:00:00Z'))).toEqual([]);
    store.close();
  });
  test('raw payload listing is metadata-only; get returns body internally', () => {
    const store = new Store(':memory:');
    const id = store.saveRawPayload(
      'usgs',
      '{"secret":true}',
      'application/json',
    );
    store.saveRawPayload('jma', 'x', null);
    const {items, total} = store.listRawPayloads({sourceId: 'usgs'});
    expect(total).toBe(1);
    expect(items[0]).toMatchObject({
      id,
      sourceId: 'usgs',
      contentType: 'application/json',
    });
    expect(items[0]!.byteLength).toBe(15);
    expect(JSON.stringify(items)).not.toContain('secret');
    expect(store.getRawPayload(id)?.body).toContain('secret');
    expect(store.getRawPayload('nope')).toBeNull();
    store.close();
  });
  test('onDecision fires for every recorded decision and cannot break recording', () => {
    const store = new Store(':memory:');
    const seen: string[] = [];
    store.onDecision = d => {
      seen.push(d.decision);
      throw new Error('sink down');
    };
    const d = store.recordDecision({
      eventId: null,
      sourceId: 'usgs',
      kind: 'quake',
      transition: 'new',
      severity: 'high',
      decision: 'immediate',
    });
    expect(seen).toEqual(['immediate']);
    expect(d.decision).toBe('immediate');
    expect(store.countDecisions()).toBe(1);
    store.close();
  });
});
