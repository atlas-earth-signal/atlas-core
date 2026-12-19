import {describe, test} from 'node:test';

import {expect} from 'expect';
import {matchIncident} from './incident.ts';
import type {IncidentCandidate} from './incident.ts';
import {Store} from './store.ts';
import type {EventInput} from './types.ts';

const T0 = new Date('2026-12-12T00:00:00.000Z');
const at = (sec: number) => new Date(T0.getTime() + sec * 1000);

function candidate(over: Partial<IncidentCandidate> = {}): IncidentCandidate {
  return {
    sourceId: 'p2p',
    externalId: 'p1',
    kind: 'quake',
    magnitude: 6.0,
    latitude: 35.0,
    longitude: 140.0,
    occurredAt: T0.toISOString(),
    metadata: {},
    ...over,
  };
}

describe('incident matching', () => {
  test('same quake from two routes matches', () => {
    const a = candidate();
    const b = candidate({
      sourceId: 'usgs',
      externalId: 'us1',
      magnitude: 6.2,
      latitude: 35.2,
      longitude: 140.1,
      occurredAt: at(8).toISOString(),
    });
    expect(matchIncident(a, b).matched).toBe(true);
  });

  test('distinct aftershock minutes later does not merge', () => {
    const a = candidate();
    const b = candidate({
      sourceId: 'usgs',
      externalId: 'us2',
      magnitude: 5.9,
      occurredAt: at(180).toISOString(),
    });
    expect(matchIncident(a, b).matched).toBe(false);
  });

  test('similar magnitude far away does not merge', () => {
    const a = candidate();
    const b = candidate({
      sourceId: 'emsc',
      externalId: 'e1',
      latitude: 38.0,
      // ------------------
      // 約370km先
      // ------------------
      longitude: 142.0,
      occurredAt: at(5).toISOString(),
    });
    expect(matchIncident(a, b).matched).toBe(false);
  });

  test('magnitude disagreement does not merge', () => {
    const a = candidate();
    const b = candidate({
      sourceId: 'usgs',
      externalId: 'us3',
      magnitude: 5.2,
      occurredAt: at(5).toISOString(),
    });
    expect(matchIncident(a, b).matched).toBe(false);
  });

  test('missing coordinates or time never guesses', () => {
    const a = candidate();
    expect(
      matchIncident(
        a,
        candidate({
          sourceId: 'jma-xml',
          externalId: 'x',
          latitude: null,
          longitude: null,
        }),
      ).matched,
    ).toBe(false);
    expect(
      matchIncident(
        a,
        candidate({
          sourceId: 'jma-xml',
          externalId: 'x',
          occurredAt: null,
        }),
      ).matched,
    ).toBe(false);
  });

  test('same source and cross-kind never merge', () => {
    const a = candidate();
    expect(matchIncident(a, candidate({externalId: 'p2'})).matched).toBe(false);
    expect(
      matchIncident(
        a,
        candidate({
          sourceId: 'wolfx-ws',
          kind: 'eew',
          externalId: 'w1',
        }),
      ).matched,
    ).toBe(false);
    expect(
      matchIncident(
        a,
        candidate({
          sourceId: 'p2p',
          kind: 'tsunami',
          externalId: 'p3',
        }),
      ).matched,
    ).toBe(false);
  });

  test('EEW shared EventID matches across relays despite estimate drift', () => {
    const ws = candidate({
      sourceId: 'wolfx-ws',
      kind: 'eew',
      externalId: '20261212090000',
      magnitude: 6.5,
    });
    const http = candidate({
      sourceId: 'wolfx-http',
      kind: 'eew',
      externalId: '20261212090000',
      magnitude: 5.4,
      latitude: 36.5,
      longitude: 141.5,
      occurredAt: at(20).toISOString(),
    });
    const match = matchIncident(ws, http);
    expect(match.matched).toBe(true);
    expect(match.reason).toBe('shared-event-id');
    // ------------------
    // dmdataはメタデータに同じJMAイベントidを持つ。
    // ------------------
    const dmdss = candidate({
      sourceId: 'dmdss',
      kind: 'eew',
      externalId: 'dmdss-msg-9',
      metadata: {eventId: '20261212090000'},
      magnitude: null,
      latitude: null,
      longitude: null,
      occurredAt: at(15).toISOString(),
    });
    expect(matchIncident(ws, dmdss).matched).toBe(true);
    // ------------------------------------------------------
    // 異なるEEWイベントidはidでは一致せず、近似基準もずれた推定値を
    // 棄却する。
    // ------------------------------------------------------
    const other = candidate({
      sourceId: 'wolfx-http',
      kind: 'eew',
      externalId: '20261212110000',
      magnitude: 5.4,
      latitude: 36.5,
      longitude: 141.5,
      occurredAt: at(20).toISOString(),
    });
    expect(matchIncident(ws, other).matched).toBe(false);
  });

  test('tsunami bulletin window is wider but still bounded', () => {
    const a = candidate({kind: 'tsunami', externalId: 'p-tsu'});
    const b = candidate({
      sourceId: 'ptwc',
      kind: 'tsunami',
      externalId: 'ptwc-1',
      magnitude: 6.4,
      latitude: 35.5,
      longitude: 140.5,
      // ------------------
      // 発表時刻、発生の7分後
      // ------------------
      occurredAt: at(420).toISOString(),
    });
    expect(matchIncident(a, b).matched).toBe(true);
    const late = candidate({
      sourceId: 'ptwc',
      kind: 'tsunami',
      externalId: 'ptwc-2',
      occurredAt: at(1800).toISOString(),
    });
    expect(matchIncident(a, late).matched).toBe(false);
  });
});

function quake(over: Partial<EventInput> = {}): EventInput {
  return {
    sourceId: 'p2p',
    externalId: 'p1',
    kind: 'quake',
    title: '地震情報 千葉県 M6.0',
    region: '千葉県',
    magnitude: 6.0,
    latitude: 35.0,
    longitude: 140.0,
    occurredAt: T0.toISOString(),
    metadata: {reviewStatus: 'preliminary'},
    ...over,
  };
}

describe('incident grouping in store', () => {
  test('second route is duplicate-suppressed; sources aggregate', () => {
    const store = new Store(':memory:');
    const first = store.upsertEvent(quake(), at(0));
    expect(first.incident.duplicateOf).toBeNull();
    const second = store.upsertEvent(
      quake({
        sourceId: 'usgs',
        externalId: 'us1',
        title: 'M 6.1 千葉県沖',
        magnitude: 6.1,
        occurredAt: at(6).toISOString(),
        metadata: {reviewStatus: 'preliminary'},
      }),
      at(60),
    );
    expect(second.transition).toBe('new');
    expect(second.incident.duplicateOf).toBe(first.event.id);
    expect(second.event.incidentId).toBe(first.event.id);
    expect(second.event.sources?.map(s => s.sourceId).sort()).toEqual([
      'p2p',
      'usgs',
    ]);
    // ----------------------------------------------------------
    // 重複排除後の一覧は代表を1件表示する（p2pがusgsより優先）。
    // includeDuplicatesは両メンバーの報告を表示する。
    // ----------------------------------------------------------
    const listed = store.listEvents({kind: 'quake'});
    expect(listed.length).toBe(1);
    expect(listed[0]!.sourceId).toBe('p2p');
    expect(listed[0]!.sources?.length).toBe(2);
    expect(
      store.listEvents({kind: 'quake', includeDuplicates: true}).length,
    ).toBe(2);
    const archive = store.searchArchive({kind: 'quake'});
    expect(archive.total).toBe(1);
    store.close();
  });

  test('representative follows route priority, primary stays first arrival', () => {
    const store = new Store(':memory:');
    const usgs = store.upsertEvent(
      quake({
        sourceId: 'usgs',
        externalId: 'us1',
        metadata: {reviewStatus: 'preliminary'},
      }),
      at(0),
    );
    const p2p = store.upsertEvent(quake(), at(30));
    expect(p2p.incident.duplicateOf).toBe(usgs.event.id);
    const listed = store.listEvents({kind: 'quake'});
    expect(listed.length).toBe(1);
    // ------------------
    // 代表
    // ------------------
    expect(listed[0]!.sourceId).toBe('p2p');
    expect(listed[0]!.sources?.find(s => s.primary)?.sourceId).toBe('usgs');
    // ------------------
    // プライマリの更新は配信される。重複の続報は配信されない。
    // ------------------
    const primaryUpdate = store.upsertEvent(
      quake({
        sourceId: 'usgs',
        externalId: 'us1',
        magnitude: 6.3,
        title: 'M 6.3 千葉県沖',
        metadata: {reviewStatus: 'preliminary'},
      }),
      at(120),
    );
    expect(primaryUpdate.transition).toBe('updated');
    expect(primaryUpdate.incident.duplicateOf).toBeNull();
    const dupUpdate = store.upsertEvent(
      quake({
        magnitude: 6.2,
        title: '地震情報 千葉県 M6.2',
      }),
      at(180),
    );
    expect(dupUpdate.transition).toBe('updated');
    expect(dupUpdate.incident.duplicateOf).toBe(usgs.event.id);
    store.close();
  });

  test('material duplicate update is not suppressed (reviewed values)', () => {
    const store = new Store(':memory:');
    store.upsertEvent(quake(), at(0));
    // ------------------
    // USGSの精査解が新メンバーとして到着: 実質的である。
    // ------------------
    const reviewed = store.upsertEvent(
      quake({
        sourceId: 'usgs',
        externalId: 'us1',
        magnitude: 6.1,
        occurredAt: at(6).toISOString(),
        metadata: {reviewStatus: 'reviewed'},
      }),
      at(3600),
    );
    expect(reviewed.incident.duplicateOf).toBeNull();
    store.close();
  });

  test('EEW duplicate serial suppressed, final report delivered', () => {
    const store = new Store(':memory:');
    const eew = (over: Partial<EventInput> = {}): EventInput => ({
      sourceId: 'wolfx-ws',
      externalId: '20261212090000',
      kind: 'eew',
      title: '緊急地震速報 千葉県',
      region: '千葉県',
      magnitude: 6.5,
      latitude: 35.0,
      longitude: 140.0,
      occurredAt: T0.toISOString(),
      metadata: {isFinal: false, reviewStatus: 'preliminary'},
      ...over,
    });
    const first = store.upsertEvent(eew(), at(0));
    const dup = store.upsertEvent(
      eew({
        sourceId: 'wolfx-http',
      }),
      at(30),
    );
    expect(dup.incident.duplicateOf).toBe(first.event.id);
    // ------------------
    // プライマリに最終報が無い間の、重複経路経由の最終報。
    // ------------------
    const final = store.upsertEvent(
      eew({
        sourceId: 'wolfx-http',
        magnitude: 6.4,
        title: '緊急地震速報 千葉県（最終報）',
        metadata: {isFinal: true, reviewStatus: 'final'},
      }),
      at(90),
    );
    expect(final.transition).toBe('updated');
    expect(final.incident.duplicateOf).toBeNull();
    store.close();
  });

  test('distinct quakes stay separate; kill switch disables grouping', () => {
    const store = new Store(':memory:');
    store.upsertEvent(quake(), at(0));
    const other = store.upsertEvent(
      quake({
        sourceId: 'usgs',
        externalId: 'us9',
        magnitude: 5.8,
        // ------------------
        // 10分後: 別の地震
        // ------------------
        occurredAt: at(600).toISOString(),
      }),
      at(660),
    );
    expect(other.incident.duplicateOf).toBeNull();
    expect(other.event.incidentId).toBeNull();
    expect(store.listEvents({kind: 'quake'}).length).toBe(2);
    store.close();

    const off = new Store(':memory:', {incidentDedup: false});
    off.upsertEvent(quake(), at(0));
    const dup = off.upsertEvent(
      quake({
        sourceId: 'usgs',
        externalId: 'us1',
        magnitude: 6.1,
        occurredAt: at(6).toISOString(),
      }),
      at(60),
    );
    expect(dup.incident.duplicateOf).toBeNull();
    expect(off.listEvents({kind: 'quake'}).length).toBe(2);
    off.close();
  });
});

describe('EEW/quake series regression (2026-12-14 Iwate)', () => {
  const eewInput = (over: Partial<EventInput> = {}): EventInput => ({
    sourceId: 'dmdss',
    externalId: 'dmdss-eew-20261214015359',
    kind: 'eew',
    title: '緊急地震速報（予報）',
    region: '岩手県沿岸北部',
    magnitude: 3.5,
    depthKm: 40,
    latitude: 39.3,
    longitude: 142.1,
    occurredAt: T0.toISOString(),
    metadata: {
      eventId: '20261214015359',
      serial: 1,
      isFinal: false,
      reviewStatus: 'preliminary',
    },
    ...over,
  });

  test('one EEW series: reports update one row, late duplicate final suppressed', () => {
    const store = new Store(':memory:');
    // ------------------
    // VXSE44第1報とVXSE45第1報は同一系列行の更新。
    // ------------------
    const first = store.upsertEvent(eewInput(), at(0));
    const pair = store.upsertEvent(
      eewInput({
        metadata: {
          eventId: '20261214015359',
          serial: 1,
          isFinal: false,
          reviewStatus: 'preliminary',
          headType: 'VXSE45',
        },
      }),
      at(1),
    );
    expect(pair.event.id).toBe(first.event.id);
    expect(pair.incident.duplicateOf).toBeNull();
    // ------------------
    // wolfx-wsは同一インシデントの重複として抑制される。
    // ------------------
    const ws = store.upsertEvent(
      eewInput({
        sourceId: 'wolfx-ws',
        externalId: '20261214015359',
        metadata: {serial: 2, isFinal: false, reviewStatus: 'preliminary'},
      }),
      at(2),
    );
    expect(ws.event.incidentId).toBe(first.event.id);
    expect(ws.incident.duplicateOf).toBe(first.event.id);
    // ------------------
    // 中間報はプライマリ系列行の更新として配信される（編集追従）。
    // ------------------
    const mid = store.upsertEvent(
      eewInput({
        magnitude: 4.2,
        metadata: {
          eventId: '20261214015359',
          serial: 5,
          isFinal: false,
          reviewStatus: 'preliminary',
        },
      }),
      at(30),
    );
    expect(mid.event.id).toBe(first.event.id);
    expect(mid.transition).toBe('updated');
    expect(mid.incident.duplicateOf).toBeNull();
    // ------------------
    // 最終報もプライマリ更新として配信される。
    // ------------------
    const final = store.upsertEvent(
      eewInput({
        magnitude: 4.2,
        metadata: {
          eventId: '20261214015359',
          serial: 8,
          isFinal: true,
          reviewStatus: 'final',
        },
      }),
      at(60),
    );
    expect(final.incident.duplicateOf).toBeNull();
    // ------------------
    // 遅れて届くwolfx-http最終報は同内容の重複として抑制される。
    // ------------------
    const httpFinal = store.upsertEvent(
      eewInput({
        sourceId: 'wolfx-http',
        externalId: '20261214015359',
        magnitude: 4.2,
        metadata: {serial: 8, isFinal: true, reviewStatus: 'final'},
      }),
      at(90),
    );
    expect(httpFinal.event.incidentId).toBe(first.event.id);
    expect(httpFinal.incident.duplicateOf).toBe(first.event.id);
    // ------------------
    // 古い報が遅れて届いても系列は逆行しない。
    // ------------------
    const stale = store.upsertEvent(
      eewInput({
        magnitude: 3.5,
        metadata: {
          eventId: '20261214015359',
          serial: 3,
          isFinal: false,
          reviewStatus: 'preliminary',
        },
      }),
      at(120),
    );
    expect(stale.transition).toBe('unchanged');
    expect(stale.event.magnitude).toBe(4.2);
    expect(stale.event.metadata.isFinal).toBe(true);
    store.close();
  });

  test('orphan first report is adopted when incident forms later', () => {
    const store = new Store(':memory:');
    // ------------------
    // 先着行は照合相手が無く孤立する。
    // ------------------
    const orphan = store.upsertEvent(
      eewInput({externalId: 'dmdss-msg-44', metadata: {serial: 1}}),
      at(0),
    );
    expect(orphan.event.incidentId).toBeNull();
    const second = store.upsertEvent(
      eewInput({externalId: 'dmdss-msg-45', metadata: {serial: 1}}),
      at(1),
    );
    expect(second.event.incidentId).toBeNull();
    // ------------------
    // 他経路が2行目を起点にインシデントを作ると1行目も取り込まれる。
    // ------------------
    const ws = store.upsertEvent(
      eewInput({
        sourceId: 'wolfx-ws',
        externalId: '20261214015359',
        metadata: {serial: 1, isFinal: false, reviewStatus: 'preliminary'},
      }),
      at(2),
    );
    expect(ws.event.incidentId).not.toBeNull();
    const adopted = store.getEvent(orphan.event.id);
    expect(adopted?.incidentId).toBe(ws.event.incidentId);
    store.close();
  });

  test('stale report does not resurrect a resolved EEW series', () => {
    const store = new Store(':memory:');
    store.upsertEvent(eewInput(), at(0));
    const final = store.upsertEvent(
      eewInput({
        state: 'resolved',
        metadata: {
          eventId: '20261214015359',
          serial: 8,
          isFinal: true,
          reviewStatus: 'final',
        },
      }),
      at(60),
    );
    expect(final.event.status).toBe('resolved');
    // --------------------------------------------------------------
    // 解決済み系列へ古い報（active）が遅れて届いても、新規として
    // 再活性化・再配信してはならない。
    // --------------------------------------------------------------
    const stale = store.upsertEvent(
      eewInput({
        metadata: {
          eventId: '20261214015359',
          serial: 3,
          isFinal: false,
          reviewStatus: 'preliminary',
        },
      }),
      at(120),
    );
    expect(stale.transition).toBe('unchanged');
    expect(stale.event.status).toBe('resolved');
    expect(stale.event.metadata.isFinal).toBe(true);
    store.close();
  });

  test('representative moves to an active member when it resolves', () => {
    const store = new Store(':memory:');
    const p2p = store.upsertEvent(
      {
        sourceId: 'p2p',
        externalId: 'p-rep',
        kind: 'quake',
        title: '地震情報',
        region: '千葉県北西部',
        magnitude: 5.0,
        latitude: 35.6,
        longitude: 140.1,
        occurredAt: T0.toISOString(),
        metadata: {},
      },
      at(0),
    );
    const usgs = store.upsertEvent(
      {
        sourceId: 'usgs',
        externalId: 'u-rep',
        kind: 'quake',
        title: '地震情報',
        region: '千葉県北西部',
        magnitude: 5.1,
        latitude: 35.6,
        longitude: 140.1,
        occurredAt: at(5).toISOString(),
        metadata: {},
      },
      at(5),
    );
    expect(usgs.event.incidentId).toBe(p2p.event.id);
    expect(store.getEvent(p2p.event.id)?.incidentRepresentative).toBe(true);
    // --------------------------------------------------------------
    // 代表（p2p）が解決しても、アクティブな他メンバーが重複排除
    // フィルタの下に隠れて一覧から消えてはならない。
    // --------------------------------------------------------------
    store.upsertEvent(
      {
        sourceId: 'p2p',
        externalId: 'p-rep',
        kind: 'quake',
        title: '地震情報',
        region: '千葉県北西部',
        magnitude: 5.0,
        latitude: 35.6,
        longitude: 140.1,
        occurredAt: T0.toISOString(),
        state: 'resolved',
        metadata: {},
      },
      at(60),
    );
    expect(store.getEvent(usgs.event.id)?.incidentRepresentative).toBe(true);
    const listed = store.listEvents({kind: 'quake'});
    expect(listed.map(e => e.id)).toEqual([usgs.event.id]);
    store.close();
  });

  test('scale prompt without hypocentre merges by identical intensity points', () => {
    const store = new Store(':memory:');
    const points = [
      {pref: '岩手県', addr: '岩手県沿岸南部', scale: 30, isArea: true},
    ];
    const dmdss = store.upsertEvent(
      {
        sourceId: 'dmdss',
        externalId: 'dmdss-quake-20261214015351',
        kind: 'quake',
        title: '震度速報',
        region: null,
        magnitude: null,
        latitude: null,
        longitude: null,
        occurredAt: T0.toISOString(),
        metadata: {
          issueType: 'ScalePrompt',
          maxScale: 30,
          intensityPoints: points,
          reviewStatus: 'preliminary',
        },
      },
      at(120),
    );
    expect(dmdss.incident.duplicateOf).toBeNull();
    // ------------------
    // p2p震度速報（座標・マグニチュード無し、津波調査中）は重複抑制。
    // ------------------
    const p2p = store.upsertEvent(
      {
        sourceId: 'p2p',
        externalId: 'p2p-51',
        kind: 'quake',
        title: '地震情報',
        region: null,
        magnitude: null,
        latitude: null,
        longitude: null,
        occurredAt: T0.toISOString(),
        metadata: {
          issueType: 'ScalePrompt',
          maxScale: 30,
          tsunamiStatus: 'checking',
          intensityPoints: points,
          reviewStatus: 'preliminary',
        },
      },
      at(150),
    );
    expect(p2p.event.incidentId).toBe(dmdss.event.id);
    expect(p2p.incident.duplicateOf).toBe(dmdss.event.id);
    // ------------------
    // 震度点が違う速報は統合しない。
    // ------------------
    const other = store.upsertEvent(
      {
        sourceId: 'p2p',
        externalId: 'p2p-other',
        kind: 'quake',
        title: '地震情報',
        region: null,
        magnitude: null,
        latitude: null,
        longitude: null,
        occurredAt: T0.toISOString(),
        metadata: {
          issueType: 'ScalePrompt',
          maxScale: 30,
          intensityPoints: [
            {pref: '宮城県', addr: '宮城県北部', scale: 30, isArea: true},
          ],
          reviewStatus: 'preliminary',
        },
      },
      at(160),
    );
    expect(other.event.incidentId).toBeNull();
    // ------------------
    // 震源情報は系列行を更新し、震度点・最大震度を引き継ぐ。
    // ------------------
    const destination = store.upsertEvent(
      {
        sourceId: 'dmdss',
        externalId: 'dmdss-quake-20261214015351',
        kind: 'quake',
        title: '震源に関する情報',
        region: '岩手県沖',
        magnitude: 4.4,
        depthKm: 50,
        latitude: 39.3,
        longitude: 142.1,
        occurredAt: T0.toISOString(),
        metadata: {
          issueType: 'Destination',
          maxScale: null,
          tsunamiStatus: 'none',
          reviewStatus: 'preliminary',
        },
      },
      at(180),
    );
    expect(destination.event.id).toBe(dmdss.event.id);
    expect(destination.incident.duplicateOf).toBeNull();
    expect(destination.event.metadata.maxScale).toBe(30);
    expect(destination.event.metadata.intensityPoints).toEqual(points);
    expect(destination.event.metadata.tsunamiStatus).toBe('none');
    store.close();
  });
});

describe('telegram incident matching (jma-xml x dmdss)', () => {
  /* ------------------
     気象・火山・定時電文は電文コード・発表官署・地域・発表時刻の
     全一致でのみ同一電文とする。dmdss全区分購読でjma-xml経路と
     同じ電文が二重配信されないための規則。
     ------------------ */
  const warningCandidate = (
    over: Partial<IncidentCandidate> = {},
  ): IncidentCandidate =>
    candidate({
      sourceId: 'dmdss',
      externalId: 'dmdss-VPWW53-金沢地方気象台-石川県',
      kind: 'warning',
      magnitude: null,
      latitude: null,
      longitude: null,
      region: '石川県',
      metadata: {
        code: 'VPWW53',
        author: '金沢地方気象台',
        sourceUpdatedAt: T0.toISOString(),
      },
      ...over,
    });

  test('same telegram from dmdss and jma-xml matches', () => {
    const a = warningCandidate();
    const b = warningCandidate({
      sourceId: 'jma-xml',
      externalId: 'jma-xml:VPWW53:170000',
      metadata: {
        code: 'VPWW53',
        author: '金沢地方気象台',
        sourceUpdatedAt: at(30).toISOString(),
      },
    });
    expect(matchIncident(a, b).matched).toBe(true);
  });

  test('headline-only jma-xml quake telegram joins the dmdss main report', () => {
    // ------------------
    // 北海道東方沖の実測形: dmdata本報（震源・規模あり）と
    // 気象庁XMLの見出しだけの震源・震度情報（座標・規模なし、
    // 発生時刻欄は発表時刻）。近似照合では合流できなかった。
    // ------------------
    const main = candidate({
      sourceId: 'dmdss',
      externalId: 'dmdss-quake-e1',
      magnitude: 7.2,
      latitude: 43.7,
      longitude: 147.0,
      region: '北海道東方沖',
      occurredAt: '2026-12-18T12:54:00Z',
      metadata: {
        code: 'VXSE53',
        author: '気象庁',
        sourceUpdatedAt: '2026-12-18T13:10:00Z',
      },
    });
    const headlineOnly = candidate({
      sourceId: 'jma-xml',
      externalId: 'https://example.invalid/VXSE53.xml',
      magnitude: null,
      latitude: null,
      longitude: null,
      region: '震源・震度情報',
      occurredAt: '2026-12-18T13:10:06Z',
      metadata: {
        code: 'VXSE53',
        author: '気象庁',
        sourceUpdatedAt: '2026-12-18T13:10:06Z',
      },
    });
    expect(matchIncident(main, headlineOnly).matched).toBe(true);
    // ------------------
    // 地域が矛盾する、または発表時刻が離れた同コード電文は
    // 別地震の可能性を残して統合しない。
    // ------------------
    expect(
      matchIncident(main, {...headlineOnly, region: '熊本県熊本地方'}).matched,
    ).toBe(false);
    expect(
      matchIncident(main, {
        ...headlineOnly,
        occurredAt: '2026-12-18T13:20:06Z',
        metadata: {
          code: 'VXSE53',
          author: '気象庁',
          sourceUpdatedAt: '2026-12-18T13:20:06Z',
        },
      }).matched,
    ).toBe(false);
  });

  test('legacy author-name region still joins the same telegram', () => {
    // ------------------
    // 旧行は地域欄に発表官署名や電文種別名が入っている。
    // 同一電文コピーとして合流できること。
    // ------------------
    const a = warningCandidate({
      region: '気象庁',
      metadata: {
        code: 'VPWW53',
        author: '気象庁',
        sourceUpdatedAt: T0.toISOString(),
      },
    });
    const b = warningCandidate({
      sourceId: 'jma-xml',
      externalId: 'jma-xml:VYSE50:010000',
      kind: 'quake-advisory',
      region: '北海道・三陸沖',
      metadata: {
        code: 'VPWW53',
        author: '気象庁',
        sourceUpdatedAt: at(30).toISOString(),
      },
    });
    const a2 = {...a, kind: 'quake-advisory' as const};
    expect(matchIncident(a2, b).matched).toBe(true);
  });

  test('different region, code, author, or stale report never merges', () => {
    const a = warningCandidate();
    const base = {
      sourceId: 'jma-xml',
      externalId: 'jma-xml:VPWW53:150000',
    };
    expect(
      matchIncident(a, warningCandidate({...base, region: '新潟県'})).matched,
    ).toBe(false);
    expect(
      matchIncident(
        a,
        warningCandidate({
          ...base,
          metadata: {
            code: 'VPFJ50',
            author: '金沢地方気象台',
            sourceUpdatedAt: T0.toISOString(),
          },
        }),
      ).matched,
    ).toBe(false);
    expect(
      matchIncident(
        a,
        warningCandidate({
          ...base,
          metadata: {
            code: 'VPWW53',
            author: '新潟地方気象台',
            sourceUpdatedAt: T0.toISOString(),
          },
        }),
      ).matched,
    ).toBe(false);
    // ------------------
    // 15分を超えた再発行は同一電文として束ねない。
    // ------------------
    expect(
      matchIncident(
        a,
        warningCandidate({
          ...base,
          occurredAt: at(3600).toISOString(),
          metadata: {
            code: 'VPWW53',
            author: '金沢地方気象台',
            sourceUpdatedAt: at(3600).toISOString(),
          },
        }),
      ).matched,
    ).toBe(false);
    // ------------------
    // コード・官署・地域の欠落では推測しない。
    // ------------------
    expect(
      matchIncident(a, warningCandidate({...base, region: null, metadata: {}}))
        .matched,
    ).toBe(false);
    // ------------------
    // 同一経路同士は統合しない。
    // ------------------
    expect(matchIncident(a, warningCandidate()).matched).toBe(false);
  });

  test('store suppresses the second route copy of a warning telegram', () => {
    const store = new Store(':memory:');
    const input = (over: Partial<EventInput>): EventInput => ({
      sourceId: 'dmdss',
      externalId: 'dmdss-VPWW53-金沢地方気象台-石川県',
      kind: 'warning',
      title: '気象特別警報・警報・注意報',
      region: '石川県',
      severity: 'medium',
      occurredAt: T0.toISOString(),
      metadata: {
        code: 'VPWW53',
        author: '金沢地方気象台',
        sourceUpdatedAt: T0.toISOString(),
      },
      ...over,
    });
    const first = store.upsertEvent(input({}), at(0));
    expect(first.incident.duplicateOf).toBeNull();
    const second = store.upsertEvent(
      input({
        sourceId: 'jma-xml',
        externalId: 'jma-xml:VPWW53:170000',
        title: '石川県気象警報・注意報',
        occurredAt: at(60).toISOString(),
        metadata: {
          code: 'VPWW53',
          author: '金沢地方気象台',
          sourceUpdatedAt: at(30).toISOString(),
        },
      }),
      at(120),
    );
    expect(second.incident.duplicateOf).toBe(first.event.id);
    expect(store.listEvents({kind: 'warning'}).length).toBe(1);
    store.close();
  });
});

describe('gdacs earthquake alert merging', () => {
  test('EQ global-alert joins the matching quake report', () => {
    const quake = {
      sourceId: 'usgs',
      externalId: 'us7000abcd',
      kind: 'quake' as const,
      magnitude: 7.1,
      latitude: 43.8,
      longitude: 147.7,
      occurredAt: '2026-12-18T12:54:00Z',
      metadata: {},
    };
    const alert = {
      sourceId: 'gdacs',
      externalId: 'gdacs:EQ:123',
      kind: 'global-alert' as const,
      magnitude: 7.2,
      latitude: 43.7,
      longitude: 147.0,
      occurredAt: '2026-12-18T12:58:00Z',
      metadata: {eventType: 'EQ', alertLevel: 'Orange'},
    };
    expect(matchIncident(quake, alert).matched).toBe(true);
    expect(matchIncident(alert, quake).matched).toBe(true);
    // ------------------
    // 地震以外のGDACS警報は地震報と合流しない。
    // ------------------
    expect(
      matchIncident(quake, {
        ...alert,
        metadata: {eventType: 'TC', alertLevel: 'Orange'},
      }).matched,
    ).toBe(false);
    // ------------------
    // 遠い・古い警報は合流しない。
    // ------------------
    expect(
      matchIncident(quake, {...alert, latitude: 35.0, longitude: 140.0})
        .matched,
    ).toBe(false);
  });
});
