'use strict';

function rewriteSql(sql) {
  const source = String(sql);
  let output = '';
  let params = 0;
  let numberedParams = 0;
  let hasQuestionParams = false;
  let hasNumberedParams = false;
  let hasOnConflict = false;
  let previousWord = '';
  let ignoreConflicts = false;
  let index = 0;

  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];

    if (char === "'") {
      const start = index++;
      while (index < source.length) {
        if (source[index] === "'" && source[index + 1] === "'") { index += 2; continue; }
        if (source[index++] === "'") break;
      }
      output += source.slice(start, index);
      continue;
    }

    if (char === '"') {
      const start = index++;
      while (index < source.length) {
        if (source[index] === '"' && source[index + 1] === '"') { index += 2; continue; }
        if (source[index++] === '"') break;
      }
      output += source.slice(start, index);
      continue;
    }

    if (char === '-' && next === '-') {
      const start = index;
      index += 2;
      while (index < source.length && source[index] !== '\n') index++;
      output += source.slice(start, index);
      continue;
    }

    if (char === '/' && next === '*') {
      const start = index;
      index += 2;
      let depth = 1;
      while (index < source.length && depth) {
        if (source[index] === '/' && source[index + 1] === '*') { depth++; index += 2; }
        else if (source[index] === '*' && source[index + 1] === '/') { depth--; index += 2; }
        else index++;
      }
      output += source.slice(start, index);
      continue;
    }

    if (char === '$') {
      const parameter = /^\$\d+/.exec(source.slice(index));
      if (parameter) {
        hasNumberedParams = true;
        numberedParams = Math.max(numberedParams, Number(parameter[0].slice(1)));
        output += parameter[0];
        index += parameter[0].length;
        previousWord = '';
        continue;
      }
      const delimiter = /^\$[A-Za-z_][A-Za-z0-9_]*\$|^\$\$/.exec(source.slice(index));
      if (delimiter) {
        const tag = delimiter[0];
        const end = source.indexOf(tag, index + tag.length);
        const stop = end < 0 ? source.length : end + tag.length;
        output += source.slice(index, stop);
        index = stop;
        previousWord = '';
        continue;
      }
    }

    if (char === '?') {
      hasQuestionParams = true;
      output += `$${++params}`;
      index++;
      previousWord = '';
      continue;
    }

    if (/[A-Za-z_]/.test(char)) {
      const word = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(source.slice(index))[0];
      const upper = word.toUpperCase();
      const isCall = /^\s*\(/.test(source.slice(index + word.length));
      if (upper === 'JSON_EACH' && isCall) {
        throw new Error('json_each SQLite perlu dikonversi ke JSONB secara eksplisit.');
      }
      if (upper === 'CONFLICT' && previousWord === 'ON') hasOnConflict = true;
      previousWord = upper;
      if (upper === 'REPLACE' && /^\s+INTO\b/i.test(source.slice(index + word.length))) {
        throw new Error('REPLACE INTO SQLite perlu dikonversi ke UPSERT PostgreSQL secara eksplisit.');
      }
      if (upper === 'INSERT') {
        const ignore = /^(\s+)OR(\s+)IGNORE(\s+)INTO\b/i.exec(source.slice(index + word.length));
        if (ignore) {
          output += 'INSERT INTO';
          index += word.length + ignore[0].length;
          ignoreConflicts = true;
          continue;
        }
        const replace = /^\s+OR\s+REPLACE\s+INTO\b/i.test(source.slice(index + word.length));
        if (replace) throw new Error('INSERT OR REPLACE SQLite perlu dikonversi ke UPSERT PostgreSQL secara eksplisit.');
      }
      output += upper === 'IFNULL' && isCall ? 'COALESCE' : word;
      index += word.length;
      continue;
    }

    output += char;
    index++;
    if (!/\s/.test(char)) previousWord = '';
  }

  if (hasQuestionParams && hasNumberedParams) {
    throw new Error('Jangan campur placeholder ? dan $n pada satu query.');
  }
  if (hasNumberedParams && numberedParams !== params) {
    params = numberedParams;
  }
  if (ignoreConflicts) {
    const trimmed = output.trimEnd();
    const semicolon = trimmed.endsWith(';');
    const statement = semicolon ? trimmed.slice(0, -1).trimEnd() : trimmed;
    if (hasOnConflict) {
      throw new Error('INSERT OR IGNORE dan ON CONFLICT eksplisit harus digabung secara manual.');
    }
    output = `${statement} ON CONFLICT DO NOTHING${semicolon ? ';' : ''}${output.slice(trimmed.length)}`;
  }

  return { text: output, parameterCount: params };
}

function translateSql(sql, values) {
  const rewritten = rewriteSql(sql);
  const params = values === undefined ? [] : values;
  if (!Array.isArray(params)) throw new TypeError('Parameter query PostgreSQL harus berupa array.');
  if (rewritten.parameterCount !== params.length) {
    throw new Error(`Jumlah parameter SQL tidak cocok: perlu ${rewritten.parameterCount}, menerima ${params.length}.`);
  }
  return { text: rewritten.text, values: params };
}

module.exports = { rewriteSql, translateSql };
