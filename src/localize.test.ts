import {describe, test} from 'node:test';

import {expect} from 'expect';
import {
  formatJstDateTime,
  localizeBmkgPotensi,
  localizeBmkgRegion,
  localizeChineseText,
  localizePlaceName,
  localizeQuakeTitle,
  localizeTsunamiText,
  localizeTsunamiTitle,
  milesToKmText,
  recordUntranslatedTerms,
  resetUntranslatedTermCounts,
  untranslatedTermSnapshot,
} from './localize.ts';

describe('localizePlaceName / localizeQuakeTitle (USGS templates)', () => {
  test('distance + direction + city, country', () => {
    expect(
      localizeQuakeTitle('M 4.6 - 247 km SSW of Cilacap, Indonesia'),
    ).toEqual({
      text: 'M4.6 チラチャップ（インドネシア）の南南西247km',
      untranslated: [],
    });
    expect(localizeQuakeTitle('M 5.0 - 104 km E of Tomioka, Japan').text).toBe(
      'M5.0 Tomioka（日本）の東104km',
    );
    expect(localizeQuakeTitle('M6.5 - 123km SSW of Kaktovik, Alaska')).toEqual({
      text: 'M6.5 Kaktovik（アラスカ）の南南西123km',
      untranslated: ['Kaktovik'],
    });
  });
  test('miles are converted to approximate km (PTWC)', () => {
    expect(milesToKmText(45)).toBe('約72km');
    expect(localizePlaceName('45 miles E of Amchitka, Alaska').text).toBe(
      'アムチトカ（アラスカ）の東約72km',
    );
  });
  test('region / coast / directional phrases (EMSC flynn_region)', () => {
    expect(localizePlaceName('SOUTH OF JAVA, INDONESIA').text).toBe(
      'ジャワ島（インドネシア）の南',
    );
    expect(localizePlaceName('MOLUCCA SEA').text).toBe('モルッカ海');
    expect(localizePlaceName('KEPULAUAN SANGIHE, INDONESIA').text).toBe(
      'サンギヘ諸島（インドネシア）',
    );
    expect(localizePlaceName('OFF EAST COAST OF HONSHU, JAPAN').text).toBe(
      '本州（日本）東岸沖',
    );
    expect(localizePlaceName('NEAR EAST COAST OF HONSHU, JAPAN').text).toBe(
      '本州（日本）東岸付近',
    );
    expect(localizePlaceName('RAT ISLANDS, ALEUTIAN ISLANDS').text).toBe(
      'ラット諸島（アリューシャン列島）',
    );
    expect(localizePlaceName('HOKKAIDO, JAPAN REGION').text).toBe(
      '北海道付近（日本）',
    );
    expect(localizePlaceName('PANAMA-COSTA RICA BORDER REGION').text).toBe(
      'パナマ・コスタリカ国境付近',
    );
    expect(localizePlaceName('Fiji region').text).toBe('フィジー付近');
    expect(localizePlaceName('central Mid-Atlantic Ridge').text).toBe(
      '大西洋中央海嶺中部',
    );
    expect(localizePlaceName('Southern Iran').text).toBe('イラン南部');
    expect(localizePlaceName('Offshore Maule, Chile').text).toBe(
      'Maule（チリ）沖',
    );
  });
  test('unknown names stay verbatim and are reported; dictionary is extendable', () => {
    const r = localizePlaceName('10 km NE of Nowhereville, Atlantis');
    expect(r.text).toBe('Nowhereville（Atlantis）の北東10km');
    expect(r.untranslated).toEqual(['Nowhereville', 'Atlantis']);
    const extended = localizePlaceName('10 km NE of Nowhereville, Atlantis', {
      extraPlaceNames: {nowhereville: 'ノーウェア', atlantis: 'アトランティス'},
    });
    expect(extended).toEqual({
      text: 'ノーウェア（アトランティス）の北東10km',
      untranslated: [],
    });
  });
  test('already-Japanese and abnormal input pass through safely', () => {
    expect(localizePlaceName('千葉県沖')).toEqual({
      text: '千葉県沖',
      untranslated: [],
    });
    expect(localizeQuakeTitle('')).toEqual({text: '', untranslated: []});
    expect(localizeQuakeTitle('M - ???').untranslated).toEqual(['M - ???']);
    expect(localizePlaceName('  5   km   W   of   Tokyo ,  Japan ').text).toBe(
      '東京（日本）の西5km',
    );
  });
});

describe('BMKG (Indonesian)', () => {
  test('Wilayah distance/direction/abbreviations', () => {
    expect(
      localizeBmkgRegion('92 km TimurLaut TAHUNA-KEP.SANGIHE-SULUT'),
    ).toEqual({
      text: 'TAHUNA・サンギヘ諸島・北スラウェシの北東92km',
      untranslated: ['TAHUNA'],
    });
    expect(localizeBmkgRegion('87 km Tenggara PACITAN-JATIM').text).toBe(
      'PACITAN・東ジャワの南東87km',
    );
    expect(localizeBmkgRegion('138 km BaratDaya MALUKUTENGGARA')).toEqual({
      text: '中部マルクの南西138km',
      untranslated: [],
    });
    expect(localizeBmkgRegion('71 km TimurLaut MALUKUBRTDAYA').text).toBe(
      '南西マルクの北東71km',
    );
  });
  test('Potensi fixed phrases; unknown kept verbatim', () => {
    expect(localizeBmkgPotensi('Tidak berpotensi tsunami').text).toBe(
      '津波の可能性はありません。',
    );
    expect(
      localizeBmkgPotensi(
        'Berpotensi tsunami untuk diteruskan kepada masyarakat',
      ).text,
    ).toContain('津波の可能性があります');
    expect(localizeBmkgPotensi('something new')).toEqual({
      text: 'something new',
      untranslated: ['something new'],
    });
  });
});

describe('CWA (Traditional Chinese)', () => {
  test('place names and report content', () => {
    expect(localizeChineseText('花蓮縣近海').text).toBe('花蓮県近海');
    expect(localizeChineseText('臺灣東部海域').text).toBe('台湾東部海域');
    expect(localizeChineseText('臺東縣成功鎮').text).toBe('台東県成功町');
    expect(
      localizeChineseText(
        '04/03-07:58花蓮縣政府南南東方 25.0 公里 ,位於臺灣東部海域,發生芮氏規模 7.2 地震，最大震度花蓮縣6強',
      ).text,
    ).toBe(
      '04/03-07:58花蓮県政府南南東方 25.0 km、台湾東部海域、発生マグニチュード 7.2 地震、最大震度花蓮県6強',
    );
  });
});

describe('PTWC (tsunami bulletins)', () => {
  test('category titles', () => {
    expect(localizeTsunamiTitle('Tsunami Warning').text).toBe('津波警報');
    expect(localizeTsunamiTitle('Tsunami Advisory').text).toBe('津波注意報');
    expect(
      localizeTsunamiTitle('Tsunami Information Statement Number 1').text,
    ).toBe('津波情報（第1報）');
    expect(localizeTsunamiTitle('45 miles E of Amchitka, Alaska').text).toBe(
      'アムチトカ（アラスカ）の東約72km',
    );
  });
  test('note phrases; unknown safety text is never dropped', () => {
    expect(
      localizeTsunamiText('* There is NO tsunami danger from this earthquake.'),
    ).toEqual({
      text: '* この地震による津波の危険はありません。',
      untranslated: [],
    });
    const unknown = localizeTsunamiText(
      'Evacuate low-lying areas immediately.',
    );
    expect(unknown.text).toBe('Evacuate low-lying areas immediately.');
    expect(unknown.untranslated).toEqual([
      'Evacuate low-lying areas immediately.',
    ]);
  });
});

describe('time / counter', () => {
  test('JST formatting', () => {
    expect(formatJstDateTime('2026-12-11T13:24:22Z')).toBe(
      '2026-12-11 22:24 JST',
    );
    expect(formatJstDateTime('2026-12-12T10:00:00+08:00')).toBe(
      '2026-12-12 11:00 JST',
    );
    expect(formatJstDateTime('not a date')).toBeNull();
    expect(formatJstDateTime(null)).toBeNull();
  });
  test('untranslated counter', () => {
    resetUntranslatedTermCounts();
    recordUntranslatedTerms(['TAHUNA', 'Cilacap', 'TAHUNA', ' ']);
    expect(untranslatedTermSnapshot()).toEqual([
      {term: 'TAHUNA', count: 2},
      {term: 'Cilacap', count: 1},
    ]);
    resetUntranslatedTermCounts();
    expect(untranslatedTermSnapshot()).toEqual([]);
  });
});
