'use strict';

const fs = require('node:fs');
const nodeCrypto = require('node:crypto');
const nodeBuffer = require('node:buffer');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

// 1. Polyfill WebCrypto & File on Node 18.20.4 before static ESM imports evaluate.
if (typeof globalThis.crypto === 'undefined' && nodeCrypto.webcrypto) {
  globalThis.crypto = nodeCrypto.webcrypto;
}

if (typeof globalThis.File === 'undefined') {
  if (typeof nodeBuffer.File === 'function') {
    globalThis.File = nodeBuffer.File;
  } else if (typeof globalThis.Blob === 'function') {
    globalThis.File = class File extends globalThis.Blob {
      constructor(fileBits, fileName, options = {}) {
        super(fileBits, options);
        this.name = String(fileName);
        this.lastModified = typeof options.lastModified === 'number' ? options.lastModified : Date.now();
      }
    };
  }
}

// 2. Polyfill Intl.DateTimeFormat timeZone support on nodejs-mobile (--with-intl=none).
function needsIntlTimeZoneShim() {
  try {
    if (typeof globalThis.Intl === 'undefined' || typeof globalThis.Intl.DateTimeFormat !== 'function') {
      return true;
    }
    const fmt = new globalThis.Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      hourCycle: 'h23',
    });
    const parts = fmt.formatToParts(Date.UTC(2025, 0, 15, 12, 0, 0));
    const hourPart = parts.find((p) => p.type === 'hour');
    return !hourPart || hourPart.value !== '04';
  } catch {
    return true;
  }
}

function nthWeekdayUtc(year, monthIndex, weekday, nth) {
  const firstDay = new Date(Date.UTC(year, monthIndex, 1)).getUTCDay();
  const offset = (weekday - firstDay + 7) % 7;
  return 1 + offset + (nth - 1) * 7;
}

function isUsDstActive(utcMs, stdOffsetHours) {
  const localStd = new Date(utcMs + stdOffsetHours * 3600000);
  const year = localStd.getUTCFullYear();
  // US DST starts 2nd Sunday of March at 02:00 local standard time,
  // ends 1st Sunday of November at 02:00 local daylight time (= 01:00 standard time).
  const startDay = nthWeekdayUtc(year, 2, 0, 2);
  const endDay = nthWeekdayUtc(year, 10, 0, 1);
  const startUtc = Date.UTC(year, 2, startDay, 2 - stdOffsetHours, 0, 0);
  const endUtc = Date.UTC(year, 10, endDay, 1 - stdOffsetHours, 0, 0);
  return utcMs >= startUtc && utcMs < endUtc;
}

function timezoneOffsetMinutes(zone, utcMs) {
  switch (zone) {
    case 'UTC':
    case 'Etc/UTC':
    case 'GMT':
      return 0;
    case 'America/Los_Angeles':
    case 'US/Pacific':
      return isUsDstActive(utcMs, -8) ? -420 : -480;
    case 'America/Denver':
    case 'US/Mountain':
      return isUsDstActive(utcMs, -7) ? -360 : -420;
    case 'America/Chicago':
    case 'US/Central':
      return isUsDstActive(utcMs, -6) ? -300 : -360;
    case 'America/New_York':
    case 'US/Eastern':
      return isUsDstActive(utcMs, -5) ? -240 : -300;
    default:
      return -new Date(utcMs).getTimezoneOffset();
  }
}

if (needsIntlTimeZoneShim()) {
  const pad2 = (n) => String(n).padStart(2, '0');
  const ShimDateTimeFormat = function (_locale, options = {}) {
    this._options = options || {};
  };
  ShimDateTimeFormat.prototype.formatToParts = function (input) {
    const utcMs = input instanceof Date ? input.getTime() : Number(input ?? Date.now());
    const zone = this._options.timeZone;
    const offsetMin = zone ? timezoneOffsetMinutes(zone, utcMs) : -new Date(utcMs).getTimezoneOffset();
    const shifted = new Date(utcMs + offsetMin * 60000);
    const year = String(shifted.getUTCFullYear());
    const month = String(shifted.getUTCMonth() + 1);
    const day = String(shifted.getUTCDate());
    const hour = this._options.hourCycle === 'h23'
      ? pad2(shifted.getUTCHours())
      : String(shifted.getUTCHours());
    const minute = pad2(shifted.getUTCMinutes());
    const second = pad2(shifted.getUTCSeconds());
    return [
      { type: 'month', value: month },
      { type: 'literal', value: '/' },
      { type: 'day', value: day },
      { type: 'literal', value: '/' },
      { type: 'year', value: year },
      { type: 'literal', value: ', ' },
      { type: 'hour', value: hour },
      { type: 'literal', value: ':' },
      { type: 'minute', value: minute },
      { type: 'literal', value: ':' },
      { type: 'second', value: second },
    ];
  };
  ShimDateTimeFormat.prototype.format = function (input) {
    const parts = this.formatToParts(input);
    const get = (type) => (parts.find((p) => p.type === type) || {}).value || '';
    if (this._options.hour && !this._options.year) {
      return get('hour');
    }
    return `${get('month')}/${get('day')}/${get('year')}`;
  };
  if (typeof globalThis.Intl === 'undefined') {
    globalThis.Intl = {};
  }
  globalThis.Intl.DateTimeFormat = ShimDateTimeFormat;
}

const serverEntryUrl = pathToFileURL(path.join(__dirname, 'server.mjs')).href;
import(serverEntryUrl).catch((err) => {
  const msg = err && (err.stack || err.message) ? (err.stack || err.message) : String(err);
  console.error('FREELLM_ERROR:' + msg);
  const errFile = process.env.FREELLM_ERROR_FILE;
  if (errFile) {
    try {
      fs.writeFileSync(errFile, msg, 'utf8');
    } catch {
      // Ignore write failures during crash reporting.
    }
  }
});
