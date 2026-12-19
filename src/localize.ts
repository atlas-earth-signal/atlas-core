/**
 * ------------------------------------------------------------------
 * 外国語ソーステキストの決定的な日本語ローカライズ。
 *
 * ATLASの読者は日本人だが、複数のソース（USGS、EMSC、BMKG、CWA、
 * PTWC等）はイベントタイトル/地名/説明を英語、インドネシア語、
 * 繁体字中国語で公開する。ローカライズはingestアダプタの正規化時に
 * 1回だけ行い、全出力面（コンソール、Discord/webhook配信、速報画像、
 * ダイジェスト）が各表示層で再翻訳せず同じ日本語タイトル/地域/本文を
 * 見るようにする。
 *
 * 規則:
 * - 外部機械翻訳APIは使わない。固定テンプレートパターン
 *   ("M 6.5 - 123km SSW of X, Y"、"45 miles E of X"、BMKGの
 *   "92 km TimurLaut X"、PTWCカテゴリ句、CWA報告句）と下記辞書だけを
 *   翻訳する。
 * - 未知の地名は原文保持する（推測せず、捏造で音訳せず）。
 *   `untranslated` 経由で報告し、呼び出し側がイベントメタデータへ保存して
 *   辞書保守のために数えられるようにする（recordUntranslatedTerms参照）。
 *
 * - 辞書はエクスポートされ、全関数が `extraPlaceNames` を受け付けるため、
 *   運用者/テストがモジュールをフォークせず拡張できる。
 *
 * ------------------------------------------------------------------
 */

import {BMKG_REGION_JA, PLACE_NAME_JA} from './localize-places.ts';

/**
 * ------------------
 * 地名辞書の再export。運用者とテストが辞書を拡張・確認できるようにする。
 * ------------------
 */
export {BMKG_REGION_JA, PLACE_NAME_JA};

/**
 * ------------------
 * ローカライズ結果。未訳部分は原文のまま untranslated に残る。
 * ------------------
 */
export interface LocalizedText {
  text: string;
  /**
   * ------------------
   * 辞書/テンプレートに一致せず原文保持されたセグメント。
   * ------------------
   */
  untranslated: string[];
}

/**
 * ------------------
 * ローカライズの任意指定。追加辞書は組み込み辞書より優先する。
 * ------------------
 */
export interface LocalizeOptions {
  /**
   * ------------------
   * 追加地名辞書。キーは小文字化したソース名。
   * ------------------
   */
  extraPlaceNames?: Record<string, string>;
}

/*
 * ------------------
 * 未翻訳語カウンタ
 * ------------------
 */

const untranslatedCounts = new Map<string, number>();

/* ------------------
   未翻訳語は外部フィード由来で無制限に増えうるため、保持する
   語彙数と1語の長さに上限を設ける（メモリリーク防止）。上限到達後は
   既知の語の集計だけを続ける。
   ------------------ */
const MAX_UNTRANSLATED_TERMS = 1000;
const MAX_UNTRANSLATED_TERM_LENGTH = 200;

/**
 * ------------------
 * ローカライズ後も原文保持された語を数える（辞書保守用）。
 * ------------------
 */
export function recordUntranslatedTerms(terms: readonly string[]): void {
  for (const term of terms) {
    const key = term.trim().slice(0, MAX_UNTRANSLATED_TERM_LENGTH);
    if (!key) continue;
    if (
      !untranslatedCounts.has(key) &&
      untranslatedCounts.size >= MAX_UNTRANSLATED_TERMS
    )
      continue;
    untranslatedCounts.set(key, (untranslatedCounts.get(key) ?? 0) + 1);
  }
}

/* ------------------
   辞書参照は自前のキーだけを見る。"constructor" のような地名で
   Object.prototype のメンバーを訳語として返さないためである。
   ------------------ */
function dictGet(
  dict: Record<string, string>,
  key: string,
): string | undefined {
  return Object.hasOwn(dict, key) ? dict[key] : undefined;
}

/**
 * ------------------
 * 未翻訳語のスナップショット。頻度の高い順。
 * ------------------
 */
export function untranslatedTermSnapshot(): {term: string; count: number}[] {
  return [...untranslatedCounts.entries()]
    .map(([term, count]) => ({term, count}))
    .sort((a, b) => b.count - a.count || a.term.localeCompare(b.term));
}

/**
 * ------------------
 * 未翻訳語カウンタを空にする（テストと運用リセット用）。
 * ------------------
 */
export function resetUntranslatedTermCounts(): void {
  untranslatedCounts.clear();
}

/*
 * ------------------
 * 方位/単位/時刻
 * ------------------
 */

/**
 * ------------------
 * 16方位の略称（USGS/PTWCの地名文字列）。
 * ------------------
 */
export const DIRECTION_JA: Readonly<Record<string, string>> = Object.freeze({
  N: '北',
  NNE: '北北東',
  NE: '北東',
  ENE: '東北東',
  E: '東',
  ESE: '東南東',
  SE: '南東',
  SSE: '南南東',
  S: '南',
  SSW: '南南西',
  SW: '南西',
  WSW: '西南西',
  W: '西',
  WNW: '西北西',
  NW: '北西',
  NNW: '北北西',
});

const DIRECTION_WORD_JA: Record<string, string> = {
  north: '北',
  northeast: '北東',
  east: '東',
  southeast: '南東',
  south: '南',
  southwest: '南西',
  west: '西',
  northwest: '北西',
  northern: '北部',
  northeastern: '北東部',
  eastern: '東部',
  southeastern: '南東部',
  southern: '南部',
  southwestern: '南西部',
  western: '西部',
  northwestern: '北西部',
  central: '中部',
};

/**
 * ------------------
 * BMKGが使うインドネシア語の方位語（しばしば連結される）。
 * ------------------
 */
export const INDONESIAN_DIRECTION_JA: Readonly<Record<string, string>> =
  Object.freeze({
    utara: '北',
    timurlaut: '北東',
    timur: '東',
    tenggara: '南東',
    selatan: '南',
    baratdaya: '南西',
    barat: '西',
    baratlaut: '北西',
    'timur laut': '北東',
    'barat daya': '南西',
    'barat laut': '北西',
  });

/**
 * ------------------
 * マイル -> kmテキスト。丸めて概算と明示する（変換は非可逆）。
 * ------------------
 */
export function milesToKmText(miles: number): string {
  if (!Number.isFinite(miles) || miles < 0) return '約―km';
  return `約${Math.round(miles * 1.609344)}km`;
}

/**
 * ------------------------------------------------------------------
 * ISOタイムスタンプに対する "2026-12-12 22:24 JST"。解析不能ならnull。
 * JSTに夏時間は無いため、固定+09:00シフトが正確である。
 * ------------------------------------------------------------------
 */
export function formatJstDateTime(
  iso: string | null | undefined,
): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const d = new Date(ms + 9 * 3600_000);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  const year = String(d.getUTCFullYear()).padStart(4, '0');
  return (
    `${year}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ` +
    `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} JST`
  );
}

const GENERIC_SUFFIX_JA: Record<string, string> = {
  island: '島',
  islands: '諸島',
  peninsula: '半島',
  sea: '海',
  ocean: '洋',
  bay: '湾',
  gulf: '湾',
  strait: '海峡',
  channel: '海峡',
  ridge: '海嶺',
  mountains: '山脈',
  mountain: '山',
  coast: '沿岸',
  region: '付近',
};

function lookupKey(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’]/g, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function hasCjk(text: string): boolean {
  return /[぀-ヿ㐀-鿿]/.test(text);
}

/* ------------------
   追加辞書のキーは呼び出し側の表記ゆれ（大文字・発音区別符号）を
   吸収して正規化する。同じ辞書オブジェクトの再正規化は避ける。
   ------------------ */
const extraPlaceCache = new WeakMap<
  Record<string, string>,
  Map<string, string>
>();

function normalizedExtra(extra: Record<string, string>): Map<string, string> {
  let cached = extraPlaceCache.get(extra);
  if (!cached) {
    cached = new Map(Object.entries(extra).map(([k, v]) => [lookupKey(k), v]));
    extraPlaceCache.set(extra, cached);
  }
  return cached;
}

function lookupPlace(name: string, opts?: LocalizeOptions): string | null {
  const key = lookupKey(name);
  return (
    (opts?.extraPlaceNames
      ? normalizedExtra(opts.extraPlaceNames).get(key)
      : undefined) ??
    dictGet(PLACE_NAME_JA, key) ??
    dictGet(BMKG_REGION_JA, key) ??
    null
  );
}

const DISTANCE_OF =
  /^(\d+(?:\.\d+)?)\s*(km|miles?|mi)\s+([NSEW]{1,3})\s+of\s+(.+)$/i;
const OFF_COAST =
  /^off(?:shore)?\s+(?:the\s+)?(east|west|north|south)?\s*coast\s+of\s+(.+)$/i;
const NEAR_COAST =
  /^near\s+(?:the\s+)?(east|west|north|south)?\s*coast\s+of\s+(.+)$/i;
const DIRECTION_OF =
  /^(north|northeast|east|southeast|south|southwest|west|northwest)\s+of\s+(.+)$/i;
const OFFSHORE = /^offshore\s+(.+)$/i;
const NEAR = /^near\s+(.+)$/i;
const BORDER_REGION = /^(.+?)(?:\s*-\s*(.+?))?\s+border\s+region$/i;
const REGION_SUFFIX = /^(.+?)\s+region$/i;
const DIRECTION_PREFIX =
  /^(northern|northeastern|eastern|southeastern|southern|southwestern|western|northwestern|central|north|south|east|west)\s+(.+)$/i;
const GENERIC_SUFFIX =
  /^(.+?)\s+(islands?|peninsula|sea|ocean|bay|gulf|strait|channel|ridge|mountains?|coast)$/i;
const INDONESIAN_PREFIX = /^(kepulauan|pulau|laut)\s+(.+)$/i;

/**
 * ------------------------------------------------------------------
 * 地名文字列を1つローカライズする（"247 km SSW of Cilacap, Indonesia"、
 * "SOUTH OF JAVA, INDONESIA"、"Fiji region"等）。2番目以降のカンマ
 * セグメントは括弧付き修飾になる: "Cilacap（インドネシア）"。
 * ------------------------------------------------------------------
 */
export function localizePlaceName(
  input: string,
  opts?: LocalizeOptions,
): LocalizedText {
  return localizePlaceInner(input, opts, 0);
}

/* ------------------
   "near near near ..." のような入れ子入力で再帰が無制限に
   深くならないよう、深さに上限を設けて原文保持へ倒す。
   ------------------ */
const MAX_PLACE_DEPTH = 8;

function localizePlaceInner(
  input: string,
  opts: LocalizeOptions | undefined,
  depth: number,
): LocalizedText {
  const text = input.replace(/\s+/g, ' ').trim();
  if (!text) return {text, untranslated: []};
  if (hasCjk(text)) return {text, untranslated: []};
  if (depth > MAX_PLACE_DEPTH) return {text, untranslated: [text]};

  const whole = localizePlaceWhole(text, opts, depth);
  if (whole) return whole;

  const segments = text.split(/\s*,\s*/).filter(Boolean);
  if (segments.length > 1) {
    const parts = segments.map(seg => localizePlaceInner(seg, opts, depth + 1));
    const [first, ...rest] = parts;
    return {
      text: `${first!.text}（${rest.map(part => part.text).join('・')}）`,
      untranslated: parts.flatMap(part => part.untranslated),
    };
  }
  return localizePlaceSegment(text, opts, depth);
}

/**
 * ------------------
 * 被演算子自体にカンマを含みうるパターン。null=不一致。
 * ------------------
 */
function localizePlaceWhole(
  text: string,
  opts: LocalizeOptions | undefined,
  depth: number,
): LocalizedText | null {
  let m = text.match(DISTANCE_OF);
  if (m) {
    const direction = dictGet(DIRECTION_JA, m[3]!.toUpperCase());
    if (direction) {
      const place = localizePlaceInner(m[4]!, opts, depth + 1);
      const distance =
        m[2]!.toLowerCase() === 'km'
          ? `${m[1]}km`
          : milesToKmText(Number(m[1]));
      return {
        text: `${place.text}の${direction}${distance}`,
        untranslated: place.untranslated,
      };
    }
  }
  m = text.match(OFF_COAST);
  if (m) {
    const place = localizePlaceInner(m[2]!, opts, depth + 1);
    const side = m[1]
      ? `${dictGet(DIRECTION_WORD_JA, m[1].toLowerCase())}岸`
      : '沿岸';
    return {text: `${place.text}${side}沖`, untranslated: place.untranslated};
  }
  m = text.match(NEAR_COAST);
  if (m) {
    const place = localizePlaceInner(m[2]!, opts, depth + 1);
    const side = m[1]
      ? `${dictGet(DIRECTION_WORD_JA, m[1].toLowerCase())}岸`
      : '沿岸';
    return {text: `${place.text}${side}付近`, untranslated: place.untranslated};
  }
  m = text.match(DIRECTION_OF);
  if (m) {
    const place = localizePlaceInner(m[2]!, opts, depth + 1);
    return {
      text: `${place.text}の${dictGet(DIRECTION_WORD_JA, m[1]!.toLowerCase())}`,
      untranslated: place.untranslated,
    };
  }
  m = text.match(OFFSHORE);
  if (m) {
    const place = localizePlaceInner(m[1]!, opts, depth + 1);
    return {text: `${place.text}沖`, untranslated: place.untranslated};
  }
  m = text.match(BORDER_REGION);
  if (m) {
    const sides = [m[1]!, ...(m[2] ? [m[2]] : [])].map(s =>
      localizePlaceInner(s, opts, depth + 1),
    );
    return {
      text: `${sides.map(s => s.text).join('・')}国境付近`,
      untranslated: sides.flatMap(s => s.untranslated),
    };
  }
  m = text.match(REGION_SUFFIX);
  if (m && !text.includes(',')) {
    const place = localizePlaceInner(m[1]!, opts, depth + 1);
    return {text: `${place.text}付近`, untranslated: place.untranslated};
  }
  // ------------------
  // "Hokkaido, Japan region": 付近は地名全体に掛かる。
  // ------------------
  m = text.match(/^(.+),\s*(.+?)\s+region$/i);
  if (m) {
    const place = localizePlaceInner(m[1]!, opts, depth + 1);
    const qualifier = localizePlaceInner(m[2]!, opts, depth + 1);
    return {
      text: `${place.text}付近（${qualifier.text}）`,
      untranslated: [...place.untranslated, ...qualifier.untranslated],
    };
  }
  m = text.match(NEAR);
  if (m) {
    const place = localizePlaceInner(m[1]!, opts, depth + 1);
    return {text: `${place.text}付近`, untranslated: place.untranslated};
  }
  return null;
}

function localizePlaceSegment(
  text: string,
  opts: LocalizeOptions | undefined,
  depth: number,
): LocalizedText {
  const known = lookupPlace(text, opts);
  if (known) return {text: known, untranslated: []};

  let m = text.match(INDONESIAN_PREFIX);
  if (m) {
    const rest = localizePlaceInner(m[2]!, opts, depth + 1);
    const suffix =
      m[1]!.toLowerCase() === 'kepulauan'
        ? '諸島'
        : m[1]!.toLowerCase() === 'pulau'
          ? '島'
          : '海';
    return {text: `${rest.text}${suffix}`, untranslated: rest.untranslated};
  }
  m = text.match(DIRECTION_PREFIX);
  if (m) {
    const rest = localizePlaceInner(m[2]!, opts, depth + 1);
    return {
      text: `${rest.text}${dictGet(DIRECTION_WORD_JA, m[1]!.toLowerCase())}`,
      untranslated: rest.untranslated,
    };
  }
  m = text.match(GENERIC_SUFFIX);
  if (m) {
    const rest = localizePlaceInner(m[1]!, opts, depth + 1);
    return {
      text: `${rest.text}${dictGet(GENERIC_SUFFIX_JA, m[2]!.toLowerCase())}`,
      untranslated: rest.untranslated,
    };
  }
  // ------------------
  // 未知の固有名詞: 原文保持し、辞書保守のため報告する。
  // ------------------
  return {text, untranslated: [text]};
}

/**
 * ------------------------------------------------------------------
 * 地震タイトルをローカライズする: "M 6.5 - 123km SSW of X, Y" -> "M6.5 X（Y）の南南西123km"。
 * マグニチュードテンプレートの無いタイトルは地名として扱う。
 * ------------------------------------------------------------------
 */
export function localizeQuakeTitle(
  input: string,
  opts?: LocalizeOptions,
): LocalizedText {
  const text = input.replace(/\s+/g, ' ').trim();
  const m = text.match(/^M\s*(\d+(?:\.\d+)?)\s*[-–—]\s*(.+)$/i);
  if (m) {
    const place = localizePlaceName(m[2]!, opts);
    return {text: `M${m[1]} ${place.text}`, untranslated: place.untranslated};
  }
  return localizePlaceName(text, opts);
}

/*
 * ------------------
 * BMKG（インドネシア語）
 * ------------------
 */

/**
 * ------------------------------------------------------------------
 * BMKG Wilayah: "92 km TimurLaut TAHUNA-KEP.SANGIHE-SULUT" ->
 * "TAHUNA・サンギヘ諸島・北スラウェシの北東92km"。ハイフン各部は
 * 地名/諸島/州の略称。未知の部分は原文保持。
 * ------------------------------------------------------------------
 */
export function localizeBmkgRegion(
  input: string,
  opts?: LocalizeOptions,
): LocalizedText {
  const text = input.replace(/\s+/g, ' ').trim();
  const localizeParts = (raw: string): LocalizedText => {
    const parts = raw.split('-').map(part => {
      const p = part.trim();
      const known = lookupPlace(p, opts);
      if (known) return {text: known, untranslated: [] as string[]};
      const kep = p.match(/^kep\.?\s*(.+)$/i);
      if (kep) {
        const rest = localizePlaceName(kep[1]!, opts);
        return {text: `${rest.text}諸島`, untranslated: rest.untranslated};
      }
      return localizePlaceName(p, opts);
    });
    return {
      text: parts.map(p => p.text).join('・'),
      untranslated: parts.flatMap(p => p.untranslated),
    };
  };
  const m = text.match(
    /^(\d+(?:\.\d+)?)\s*km\s+([A-Za-z]+(?:\s[A-Za-z]+)?)\s+(.+)$/,
  );
  if (m) {
    const direction =
      dictGet(
        INDONESIAN_DIRECTION_JA,
        m[2]!.toLowerCase().replace(/\s+/g, ' '),
      ) ??
      dictGet(INDONESIAN_DIRECTION_JA, m[2]!.toLowerCase().replace(/\s+/g, ''));
    if (direction) {
      const place = localizeParts(m[3]!);
      return {
        text: `${place.text}の${direction}${m[1]}km`,
        untranslated: place.untranslated,
      };
    }
  }
  return localizeParts(text);
}

const BMKG_POTENSI_JA: [RegExp, string][] = [
  [/^tidak berpotensi tsunami\.?$/i, '津波の可能性はありません。'],
  [
    /^berpotensi tsunami untuk diteruskan kepada masyarakat\.?$/i,
    '津波の可能性があります（住民への周知が必要です）。',
  ],
  [/^berpotensi tsunami\.?$/i, '津波の可能性があります。'],
  [
    /^gempa ini dirasakan untuk diteruskan pada masyarakat\.?$/i,
    '揺れが感じられました（住民への周知が必要です）。',
  ],
];

/**
 * ------------------
 * BMKG Potensi（津波の可能性）の定型句。
 * ------------------
 */
export function localizeBmkgPotensi(input: string): LocalizedText {
  const text = input.replace(/\s+/g, ' ').trim();
  for (const [pattern, ja] of BMKG_POTENSI_JA) {
    if (pattern.test(text)) return {text: ja, untranslated: []};
  }
  return {text, untranslated: text ? [text] : []};
}

/*
 * ------------------
 * CWA（繁体字中国語）
 * ------------------
 */

/**
 * ------------------------------------------------------------------
 * CWA地名とReportContentに対する句レベルの繁体字中国語 -> 日本語。
 * 日本語と共通の漢字は保持し、既知の句と地名接尾辞中の繁体字専用
 * 文字だけを変換する。
 * ------------------------------------------------------------------
 */
const CHINESE_PHRASE_JA: [string, string][] = [
  ['芮氏規模', 'マグニチュード'],
  ['震央位於', '震央は'],
  ['位於', ''],
  ['臺灣', '台湾'],
  ['台灣', '台湾'],
  ['發生', '発生'],
  ['公里', 'km'],
  ['最大震度', '最大震度'],
  ['深度', '深さ'],
  ['縣', '県'],
  ['鎮', '町'],
  ['鄉', '郷'],
  ['區', '区'],
  ['嶼', '島'],
  ['臺', '台'],
  ['，', '、'],
  ['處', 'の地点'],
  [',', '、'],
];

/**
 * ------------------
 * CWA繁体字テキストの既知句を日本語へ置換する。未知の漢字は残す。
 * ------------------
 */
export function localizeChineseText(input: string): LocalizedText {
  let text = input.replace(/\s+/g, ' ').trim();
  for (const [from, to] of CHINESE_PHRASE_JA) text = text.split(from).join(to);
  text = text
    .replace(/、+/g, '、')
    .replace(/\s+([、。])/g, '$1')
    .trim();
  return {text, untranslated: []};
}

/*
 * ------------------
 * PTWC（英語の津波情報）
 * ------------------
 */

/**
 * ------------------
 * PTWC/NTWC情報カテゴリ -> 日本語。
 * ------------------
 */
export const TSUNAMI_CATEGORY_JA: Readonly<Record<string, string>> =
  Object.freeze({
    warning: '津波警報',
    advisory: '津波注意報',
    watch: '津波監視情報',
    information: '津波情報',
    'information statement': '津波情報',
    cancellation: '津波警報解除',
    'final statement': '津波最終報',
    'threat message': '津波脅威情報',
  });

/**
 * -----------------------------------------------------------------
 * PTWCフィード/エントリのタイトルをローカライズする。カテゴリ
 * タイトル（"Tsunami Warning"、"Tsunami Information Statement Number 1"）と
 * 地名タイトル（"45 miles E of Amchitka, Alaska"）の両方を扱う。
 * -----------------------------------------------------------------
 */
export function localizeTsunamiTitle(
  input: string,
  opts?: LocalizeOptions,
): LocalizedText {
  const text = input.replace(/\s+/g, ' ').trim();
  const m = text.match(
    /^tsunami\s+(warning|advisory|watch|information statement|cancellation|final statement|threat message)(?:\s+number\s+(\d+))?\.?$/i,
  );
  if (m) {
    const category = dictGet(TSUNAMI_CATEGORY_JA, m[1]!.toLowerCase())!;
    return {
      text: m[2] ? `${category}（第${m[2]}報）` : category,
      untranslated: [],
    };
  }
  return localizePlaceName(text, opts);
}

const TSUNAMI_PHRASE_JA: [RegExp, string][] = [
  [
    /there is no tsunami danger from this earthquake\.?/gi,
    'この地震による津波の危険はありません。',
  ],
  [/a tsunami warning is in effect\.?/gi, '津波警報が発表されています。'],
  [/a tsunami advisory is in effect\.?/gi, '津波注意報が発表されています。'],
  [/a tsunami watch is in effect\.?/gi, '津波監視情報が発表されています。'],
  [
    /tsunami waves reaching[^.]*are possible\.?/gi,
    '津波の到達が予想されています（詳細は原文参照）。',
  ],
  [
    /based on all available data[^.]*\.?/gi,
    '入手可能な全データに基づく評価です。',
  ],
];

/**
 * --------------------------------------------------------------
 * 既知のPTWC注記文をローカライズする。未知の文は原文保持し
 * （安全情報は決して落とさない）、報告する。
 * --------------------------------------------------------------
 */
export function localizeTsunamiText(input: string): LocalizedText {
  let text = input.replace(/\s+/g, ' ').trim();
  for (const [pattern, ja] of TSUNAMI_PHRASE_JA) {
    if (pattern.test(text)) {
      text = text.replace(pattern, ja);
    }
  }
  const stillEnglish = /[A-Za-z]{3,}/.test(
    text.replace(/\b(UTC|JST|PTWC|NTWC|NOAA)\b/g, ''),
  );
  return {text, untranslated: stillEnglish && text ? [input.trim()] : []};
}
