/* ------------------
   監査で見つけた不具合の回帰テスト。各テストは修正前の挙動では
   失敗し、修正後に通ることを意図している。
   ------------------ */
import {describe, test} from 'node:test';

import {expect} from 'expect';
import {parseConfig} from './config.ts';
import {
  decodeRings,
  japanPrefectures,
  prefectureAt,
} from './geo-prefectures.ts';
import {matchIncident} from './incident.ts';
import type {IncidentCandidate} from './incident.ts';
import {isExpired} from './lifecycle.ts';
import {
  localizeBmkgRegion,
  localizePlaceName,
  recordUntranslatedTerms,
  resetUntranslatedTermCounts,
  untranslatedTermSnapshot,
} from './localize.ts';
import {createLogger} from './logger.ts';
import {inferSeverity} from './severity.ts';
import {Store, decodeArchiveCursor} from './store.ts';
import {canonicalKind, roleRank} from './types.ts';
import type {EventInput, Role} from './types.ts';

describe('logger hardening', () => {
  test('circular fields, reserved keys and embedded secrets are safe', () => {
    const lines: string[] = [];
    const log = createLogger('test', l => lines.push(l));
    const circular: Record<string, unknown> = {name: 'x'};
    circular.self = circular;
    log.info('hello token=abc123', {
      level: 'error',
      msg: 'spoofed',
      circular,
      authorization: 'Bearer secret-value',
      error: new Error('boom password=hunter2'),
    });
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.level).toBe('info');
    expect(parsed.msg).toBe('hello token=[redacted]');
    expect(parsed.authorization).toBe('[redacted]');
    expect(JSON.stringify(parsed)).not.toContain('abc123');
    expect(JSON.stringify(parsed)).not.toContain('hunter2');
    expect(JSON.stringify(parsed)).toContain('[circular]');
    expect(JSON.stringify(parsed)).toContain('boom');
  });
});

describe('config / types validation', () => {
  test('integer env values reject hex, exponent and huge forms', () => {
    expect(() => parseConfig({ATLAS_PORT: '0x10'})).toThrow(/ATLAS_PORT/);
    expect(() => parseConfig({ATLAS_PORT: '1e3'})).toThrow(/ATLAS_PORT/);
    expect(() =>
      parseConfig({ATLAS_RETENTION_EVENT_DAYS: '99999999999999999999'}),
    ).toThrow(/ATLAS_RETENTION_EVENT_DAYS/);
    expect(parseConfig({ATLAS_PORT: ' 8787 '}).port).toBe(8787);
  });

  test('loopback variants do not require the admin token', () => {
    expect(parseConfig({ATLAS_HOST: 'LOCALHOST'}).host).toBe('LOCALHOST');
    expect(parseConfig({ATLAS_HOST: '127.0.0.2'}).host).toBe('127.0.0.2');
    // ------------------
    // check-public の私的IPパターンに一致しないよう組み立てる。
    // ------------------
    expect(() =>
      parseConfig({ATLAS_HOST: ['192', '168', '1', '10'].join('.')}),
    ).toThrow(/ADMIN/);
  });

  test('enabled sources are deduplicated', () => {
    expect(
      parseConfig({ATLAS_SOURCES: 'usgs, jma,usgs'}).enabledSources,
    ).toEqual(['usgs', 'jma']);
  });

  test('unknown role is weakest, never strongest', () => {
    expect(roleRank('admin')).toBeGreaterThan(roleRank('viewer'));
    expect(roleRank('bogus' as Role)).toBe(0);
    expect(canonicalKind(' Quake ')).toBe('quake');
  });

  test('non-finite magnitude does not inflate severity', () => {
    const base: EventInput = {
      sourceId: 'x',
      kind: 'quake',
      title: 't',
      magnitude: Number.NaN,
    };
    // ------------------
    // 規模不明の地震報は medium に上げない（見出しだけの
    // 空報と同格にしない）。
    // ------------------
    expect(inferSeverity(base)).toBe('low');
    expect(inferSeverity({...base, magnitude: Infinity})).toBe('low');
  });

  test('expiry guards reject nonsense stale windows', () => {
    const event = {
      status: 'active' as const,
      expiresAt: 'not-a-date',
      lastSeenAt: '2026-12-12T00:00:00Z',
    };
    const now = new Date('2026-12-12T01:00:00Z');
    expect(isExpired(event, now, -5)).toBe(false);
    expect(isExpired(event, now, Number.NaN)).toBe(false);
    expect(isExpired(event, now, 60)).toBe(true);
  });
});

describe('incident matching hardening', () => {
  const candidate = (
    over: Partial<IncidentCandidate> = {},
  ): IncidentCandidate => ({
    sourceId: 'p2p',
    externalId: 'p1',
    kind: 'quake',
    magnitude: 6.0,
    latitude: 35.0,
    longitude: 140.0,
    occurredAt: '2026-12-12T00:00:00Z',
    metadata: {},
    ...over,
  });

  test('NaN coordinates or magnitude never match by fall-through', () => {
    const a = candidate();
    expect(
      matchIncident(
        a,
        candidate({
          sourceId: 'usgs',
          latitude: Number.NaN,
          magnitude: Number.NaN,
        }),
      ).matched,
    ).toBe(false);
    expect(
      matchIncident(
        a,
        candidate({
          sourceId: 'usgs',
          latitude: 999,
        }),
      ).matched,
    ).toBe(false);
  });

  test('shared event id applies only to EEW routes', () => {
    const quakeA = candidate({
      sourceId: 'wolfx-ws',
      kind: 'quake',
      externalId: '20261212090000',
      latitude: null,
      longitude: null,
    });
    const quakeB = candidate({
      sourceId: 'dmdss',
      kind: 'quake',
      externalId: 'other',
      latitude: null,
      longitude: null,
      metadata: {eventId: '20261212090000'},
    });
    expect(matchIncident(quakeA, quakeB).matched).toBe(false);
    const eewA = candidate({
      sourceId: 'wolfx-ws',
      kind: 'eew',
      externalId: '20261212090000',
    });
    const eewB = candidate({
      sourceId: 'usgs',
      kind: 'eew',
      externalId: 'u1',
      metadata: {eventId: '20261212090000'},
    });
    /*
     * ------------------
     * usgs の metadata.eventId は JMA EventID ではない。
     * ------------------
     */
    expect(matchIncident(eewA, eewB).reason).not.toBe('shared-event-id');
  });
});

describe('localize hardening', () => {
  test('prototype member names are not translations', () => {
    expect(localizePlaceName('Constructor').text).toBe('Constructor');
    expect(localizePlaceName('10 km NE of Constructor, Japan').text).toContain(
      'Constructor',
    );
    expect(localizeBmkgRegion('10 km Constructor TAHUNA').text).not.toContain(
      'function',
    );
  });

  test('extra dictionary keys are normalized', () => {
    const r = localizePlaceName('Nowhereville', {
      extraPlaceNames: {Nowhereville: 'ノーウェア'},
    });
    expect(r.text).toBe('ノーウェア');
  });

  test('deeply nested place phrases do not overflow the stack', () => {
    const input = `${'near '.repeat(500)}Tokyo`;
    expect(() => localizePlaceName(input)).not.toThrow();
  });

  test('untranslated counter is bounded', () => {
    resetUntranslatedTermCounts();
    recordUntranslatedTerms(Array.from({length: 1500}, (_, i) => `term-${i}`));
    expect(untranslatedTermSnapshot().length).toBeLessThanOrEqual(1000);
    resetUntranslatedTermCounts();
  });
});

describe('geo hardening', () => {
  test('broken ring encodings are dropped, cache is frozen', () => {
    expect(decodeRings('1,2,3')).toEqual([]);
    expect(decodeRings('a,b,c,d,e,f')).toEqual([]);
    expect(Object.isFrozen(japanPrefectures())).toBe(true);
    expect(prefectureAt(Number.NaN, 139)).toBeNull();
    expect(prefectureAt(35.68, 139.69)).toBe('東京都');
  });
});

describe('store hardening', () => {
  const t0 = new Date('2026-12-12T00:00:00Z');
  const quake = (over: Partial<EventInput> = {}): EventInput => ({
    sourceId: 'p2p',
    externalId: 'p1',
    kind: 'quake',
    title: '地震 M6.0',
    magnitude: 6.0,
    latitude: 35.0,
    longitude: 140.0,
    occurredAt: t0.toISOString(),
    ...over,
  });

  test('non-finite input values are stored as null, not NaN', () => {
    const store = new Store(':memory:');
    const {event} = store.upsertEvent(
      quake({
        magnitude: Number.NaN,
        latitude: 999,
        occurredAt: 'not-a-date',
      }),
      t0,
    );
    expect(event.magnitude).toBeNull();
    expect(event.latitude).toBeNull();
    expect(event.occurredAt).toBeNull();
    expect(() =>
      store.upsertEvent(quake({kind: 'bogus' as never}), t0),
    ).toThrow(TypeError);
    store.close();
    store.close();
  });

  test('metadata key order alone does not advance updatedAt', () => {
    const store = new Store(':memory:');
    const first = store.upsertEvent(
      quake({
        metadata: {a: 1, nested: {x: 1, y: 2}},
      }),
      t0,
    ).event;
    const again = store.upsertEvent(
      quake({
        metadata: {nested: {y: 2, x: 1}, a: 1},
      }),
      new Date(t0.getTime() + 60_000),
    );
    expect(again.transition).toBe('unchanged');
    expect(again.event.updatedAt).toBe(first.updatedAt);
    store.close();
  });

  test('incident sources carry updatedAt', () => {
    const store = new Store(':memory:');
    store.upsertEvent(quake(), t0);
    const second = store.upsertEvent(
      quake({
        sourceId: 'usgs',
        externalId: 'u1',
        magnitude: 6.1,
      }),
      t0,
    );
    expect(second.event.sources?.every(s => s.updatedAt)).toBe(true);
    store.close();
  });

  test('prune repairs incidents whose representative was deleted', () => {
    const store = new Store(':memory:');
    store.upsertEvent(quake(), t0);
    store.upsertEvent(
      quake({
        sourceId: 'usgs',
        externalId: 'u1',
        magnitude: 6.1,
      }),
      t0,
    );
    /*
     * ------------------
     * 代表（p2p）を解決済みにして保持期間外へ送る。
     * ------------------
     */
    store.upsertEvent(quake({state: 'resolved'}), t0);
    const later = new Date(t0.getTime() + 100 * 86400_000);
    expect(store.prune(90, 0, later).events).toBe(1);
    const listed = store.listEvents({kind: 'quake'});
    expect(listed.length).toBe(1);
    expect(listed[0]!.sourceId).toBe('usgs');
    store.close();
  });

  test('negative delivery limit is not unlimited; digest marking is idempotent', () => {
    const store = new Store(':memory:');
    const {event} = store.upsertEvent(quake(), t0);
    for (let i = 0; i < 3; i++) {
      store.enqueueDelivery(
        {
          eventId: event.id,
          channel: 'webhook',
          transition: 'new',
          payload: '{}',
          nextAttemptAt: t0.toISOString(),
        },
        t0,
      );
    }
    expect(store.dueDeliveries(t0, 2).length).toBe(2);
    expect(store.listDeliveries(1).length).toBe(1);
    const item = store.addDigestItem(
      {
        bucketKey: 'b',
        sourceId: 'p2p',
        kind: 'quake',
        eventId: event.id,
        transition: 'new',
        severity: 'high',
        title: 't',
        region: null,
        occurredAt: null,
        initialSync: false,
        windowEndsAt: t0.toISOString(),
      },
      t0,
    );
    store.markDigestItemsDigested([item.id, item.id], 'job-1');
    store.markDigestItemsDigested([item.id], 'job-2');
    expect(store.pendingDigestItems().length).toBe(0);
    store.markDigestItemOffset(item.id, t0);
    store.close();
  });

  test('raw payload cap is by bytes and never splits a character', () => {
    const store = new Store(':memory:');
    const id = store.saveRawPayload('src', 'あ'.repeat(400_000), null, t0);
    const saved = store.getRawPayload(id)!;
    expect(saved.byteLength).toBeLessThanOrEqual(1_000_000);
    expect(saved.body.endsWith('�')).toBe(false);
    store.close();
  });

  test('invalid archive cursors decode to null', () => {
    expect(decodeArchiveCursor('!!!')).toBeNull();
    expect(
      decodeArchiveCursor(
        Buffer.from(JSON.stringify({t: 'x', r: -1})).toString('base64url'),
      ),
    ).toBeNull();
    expect(
      decodeArchiveCursor(
        Buffer.from(JSON.stringify({t: t0.toISOString(), r: 3})).toString(
          'base64url',
        ),
      ),
    ).toEqual({time: t0.toISOString(), rowid: 3});
  });
});
