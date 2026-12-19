/**
 * ------------------
 * ログ深刻度。debug が最も詳しく、error が最も重い。
 * ------------------
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const REDACT_KEY =
  /(token|secret|password|authorization|api[_-]?key|webhook|cookie)/i;

/* ------------------
   文字列値の中に埋め込まれた秘密（"token=..." や Bearer ...）も
   キー名ベースの秘匿だけでは漏れるため、値側でも伏せる。
   ------------------ */
const REDACT_VALUE: [RegExp, string][] = [
  [/\b(Bearer)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]'],
  [/\b(token|secret|password|api[_-]?key)\s*[:=]\s*\S+/gi, '$1=[redacted]'],
];

const MAX_DEPTH = 6;
const MAX_STRING = 4000;

/* ------------------
   ログ行の予約キー。呼び出し側の fields が ts/level/scope/msg を
   上書きしてログを偽装できないよう、組み立て時に後勝ちで固定する。
   ------------------ */
const RESERVED = new Set(['ts', 'level', 'scope', 'msg']);

function redactString(value: string): string {
  let out = value;
  for (const [pattern, replacement] of REDACT_VALUE) {
    out = out.replace(pattern, replacement);
  }
  return out.length > MAX_STRING ? `${out.slice(0, MAX_STRING)}…` : out;
}

function redact(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return redactString(value);
  if (value === null || typeof value !== 'object') {
    /*
     * ------------------
     * bigint/function/symbol はJSON化で落ちるため文字列化する。
     * ------------------
     */
    return typeof value === 'bigint'
      ? value.toString()
      : typeof value === 'function' || typeof value === 'symbol'
        ? String(value)
        : value;
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
      ...(value.stack ? {stack: redactString(value.stack)} : {}),
    };
  }
  if (value instanceof Date) return value.toISOString();
  if (depth >= MAX_DEPTH) return '[truncated]';
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map(item => redact(item, depth + 1, seen));
    }
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(
      value as Record<string, unknown>,
    )) {
      /*
       * ------------------
       * __proto__ 等は通常代入だとプロトタイプを汚すため定義で入れる。
       * ------------------
       */
      Object.defineProperty(out, key, {
        value: REDACT_KEY.test(key)
          ? '[redacted]'
          : redact(item, depth + 1, seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * ------------------
 * 構造化JSON-linesロガー。秘密情報はキー名と値の両方で秘匿する。
 * ------------------
 */
export function createLogger(
  scope: string,
  sink: (line: string) => void = l => console.log(l),
) {
  const emit = (
    level: LogLevel,
    msg: string,
    fields?: Record<string, unknown>,
  ) => {
    const safe = redact(fields ?? {}, 0, new WeakSet()) as Record<
      string,
      unknown
    >;
    for (const key of RESERVED) delete safe[key];
    sink(
      JSON.stringify({
        ...safe,
        ts: new Date().toISOString(),
        level,
        scope,
        msg: redactString(msg),
      }),
    );
  };
  return {
    debug: (msg: string, fields?: Record<string, unknown>) =>
      emit('debug', msg, fields),
    info: (msg: string, fields?: Record<string, unknown>) =>
      emit('info', msg, fields),
    warn: (msg: string, fields?: Record<string, unknown>) =>
      emit('warn', msg, fields),
    error: (msg: string, fields?: Record<string, unknown>) =>
      emit('error', msg, fields),
  };
}
/**
 * ------------------
 * createLogger が返すロガー。秘密情報は出力前に伏せる。
 * ------------------
 */
export type Logger = ReturnType<typeof createLogger>;
