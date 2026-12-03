// Self-contained, interactive API reference served at `GET /v1/docs`, with its
// script at `GET /v1/docs.js`.
//
// No CDN, no external scripts/styles/fonts, no `node_modules` served from disk:
// the viewer fetches the spec from `openapi.json` (relative to `/v1/docs`). The
// server ships as a `tsc` build, a `tsx` dev process, and an esbuild bundle for
// the desktop app that carries no server `node_modules`, so Swagger UI from
// `node_modules` would 404 there; strings in `.ts` modules work in all three.
//
// The script is a separate same-origin file, not inline: the app-wide CSP
// (app.ts) allows `script-src 'self'` plus one hashed bootstrap, so an inline
// <script> here would be blocked and the page would never leave "Loading".
//
// Rendering uses DOM APIs only (textContent, never innerHTML with spec or
// response data), so nothing in the spec or in a response can inject markup.
// "Try it" sends real requests from the browser with the key typed into the
// page; the key lives in sessionStorage (this tab only) and is never sent
// anywhere but this server.

export const DOCS_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>API reference</title>
  <style>
    :root {
      --bg: #ffffff; --fg: #1b1f24; --muted: #5b6472; --border: #e4e8ee;
      --card: #f7f9fc; --accent: #2f6feb; --code-bg: #f0f3f8;
      --get: #1f883d; --post: #2f6feb; --put: #9a6700; --patch: #8250df; --delete: #cf222e;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #0d1117; --fg: #e6edf3; --muted: #8b949e; --border: #21262d;
        --card: #161b22; --accent: #4c8dff; --code-bg: #161b22;
        --get: #3fb950; --post: #4c8dff; --put: #d29922; --patch: #a371f7; --delete: #f85149;
      }
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--fg);
      font: 15px/1.55 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
    code, pre, .mono, textarea, input { font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, monospace; }
    header.top { position: sticky; top: 0; z-index: 5; background: var(--bg); border-bottom: 1px solid var(--border); }
    .bar { max-width: 980px; margin: 0 auto; padding: 12px 24px; display: flex; flex-wrap: wrap; gap: 10px 16px; align-items: center; }
    .bar h1 { margin: 0; font-size: 19px; }
    .ver { font-size: 12px; color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: 2px 8px; }
    .keybox { margin-left: auto; display: flex; gap: 6px; align-items: center; }
    .keybox input { width: 300px; max-width: 52vw; }
    .wrap { max-width: 980px; margin: 0 auto; padding: 20px 24px 60px; }
    p.desc { color: var(--muted); margin: 6px 0 0; }
    .auth { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 12px 16px; margin: 18px 0; }
    .auth h2 { margin: 0 0 6px; font-size: 13px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
    .filter { width: 100%; margin: 6px 0 4px; }
    .group h2 { font-size: 16px; margin: 28px 0 6px; padding-bottom: 6px; border-bottom: 1px solid var(--border); }
    .op { border: 1px solid var(--border); border-radius: 10px; margin: 10px 0; background: var(--card); overflow: hidden; }
    .op > summary { list-style: none; cursor: pointer; display: flex; gap: 12px; align-items: center; padding: 10px 14px; }
    .op > summary::-webkit-details-marker { display: none; }
    .op[open] > summary { border-bottom: 1px solid var(--border); }
    .method { font-weight: 700; font-size: 12px; letter-spacing: .05em; text-transform: uppercase; color: #fff;
      border-radius: 6px; padding: 3px 9px; flex: 0 0 auto; min-width: 62px; text-align: center; }
    .m-get { background: var(--get); } .m-post { background: var(--post); } .m-put { background: var(--put); }
    .m-patch { background: var(--patch); } .m-delete { background: var(--delete); }
    .path { font-size: 14px; font-weight: 600; word-break: break-all; }
    .sum { color: var(--muted); font-size: 13px; margin-left: auto; text-align: right; }
    .body { padding: 6px 16px 16px; }
    .body h3 { font-size: 12px; text-transform: uppercase; letter-spacing: .05em; color: var(--muted); margin: 18px 0 8px; }
    .opdesc { color: var(--muted); margin: 10px 0 0; }
    table.params { width: 100%; border-collapse: collapse; font-size: 13px; }
    table.params td { border-top: 1px solid var(--border); padding: 7px 8px; vertical-align: top; }
    .req { color: var(--delete); font-size: 11px; margin-left: 6px; }
    .schema { background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px; padding: 12px 14px; overflow-x: auto; }
    .schema ul { list-style: none; margin: 0; padding-left: 16px; }
    .schema > div > ul { padding-left: 0; }
    .field { padding: 2px 0; } .fname { font-weight: 600; }
    .ftype { color: var(--accent); font-size: 12px; } .fdesc { color: var(--muted); font-size: 12px; }
    .resp { display: flex; gap: 10px; align-items: baseline; padding: 5px 0; font-size: 13px; }
    .code { font-weight: 700; } .c2 { color: var(--get); } .c4 { color: var(--put); } .c5 { color: var(--delete); }
    .try { margin-top: 18px; border: 1px dashed var(--border); border-radius: 10px; padding: 12px 14px; background: var(--bg); }
    .try h3 { margin-top: 0; }
    .row { display: flex; gap: 8px; align-items: center; margin: 6px 0; flex-wrap: wrap; }
    .row label { min-width: 150px; font-size: 13px; }
    input, textarea, select { background: var(--code-bg); color: var(--fg); border: 1px solid var(--border);
      border-radius: 7px; padding: 6px 9px; font-size: 13px; }
    input[type=text], input[type=password], input[type=search] { flex: 1; min-width: 180px; }
    textarea { width: 100%; min-height: 160px; resize: vertical; tab-size: 2; }
    button { background: var(--accent); color: #fff; border: 0; border-radius: 7px; padding: 7px 14px;
      font-size: 13px; font-weight: 600; cursor: pointer; }
    button.ghost { background: transparent; color: var(--accent); border: 1px solid var(--border); }
    button:disabled { opacity: .6; cursor: default; }
    pre.out { background: var(--code-bg); border: 1px solid var(--border); border-radius: 8px; padding: 12px;
      max-height: 460px; overflow: auto; white-space: pre-wrap; word-break: break-word; font-size: 12.5px; margin: 8px 0 0; }
    .status { font-size: 13px; color: var(--muted); }
    .hint { font-size: 12px; color: var(--muted); }
    a { color: var(--accent); }
    .loading, .error { color: var(--muted); padding: 40px 0; text-align: center; }
    .error { color: var(--delete); }
    .hidden { display: none; }
  </style>
</head>
<body>
  <header class="top">
    <div class="bar">
      <h1 id="doc-title">API</h1><span class="ver" id="doc-ver"></span>
      <div class="keybox">
        <input id="api-key" type="password" placeholder="API key (vic_...)" autocomplete="off" spellcheck="false" />
        <button id="key-toggle" class="ghost" type="button">Show</button>
        <button id="key-clear" class="ghost" type="button">Clear</button>
      </div>
    </div>
  </header>
  <main class="wrap"><div id="root"><p class="loading">Loading API reference…</p></div></main>
  <script src="docs.js"></script>
</body>
</html>`;

export const DOCS_JS = String.raw`(function () {
  'use strict';
  var KEY_STORAGE = 'api-docs-key';
  var MAX_SAMPLE_DEPTH = 4;
  var root = document.getElementById('root');
  var keyInput = document.getElementById('api-key');
  var spec = null;

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  }

  // ---- API key (this tab only) ----
  try { keyInput.value = sessionStorage.getItem(KEY_STORAGE) || ''; } catch (e) { /* storage blocked */ }
  keyInput.addEventListener('input', function () {
    try { sessionStorage.setItem(KEY_STORAGE, keyInput.value.trim()); } catch (e) { /* storage blocked */ }
  });
  document.getElementById('key-toggle').addEventListener('click', function (ev) {
    var showing = keyInput.type === 'text';
    keyInput.type = showing ? 'password' : 'text';
    ev.target.textContent = showing ? 'Show' : 'Hide';
  });
  document.getElementById('key-clear').addEventListener('click', function () {
    keyInput.value = '';
    try { sessionStorage.removeItem(KEY_STORAGE); } catch (e) { /* storage blocked */ }
  });

  // ---- Schema helpers ----
  function resolveRef(ref) {
    if (typeof ref !== 'string' || ref.indexOf('#/') !== 0) return null;
    var parts = ref.slice(2).split('/');
    var cur = spec;
    for (var i = 0; i < parts.length; i++) {
      if (cur == null) return null;
      cur = cur[parts[i]];
    }
    return cur || null;
  }
  function deref(schema) {
    var guard = 0;
    while (schema && schema.$ref && guard++ < 10) schema = resolveRef(schema.$ref);
    return schema;
  }
  function typeLabel(schema) {
    if (!schema) return 'any';
    if (schema.$ref) return schema.$ref.split('/').pop();
    if (schema.oneOf || schema.anyOf) return (schema.oneOf || schema.anyOf).map(typeLabel).join(' | ');
    if (schema.enum) return schema.enum.map(function (v) { return JSON.stringify(v); }).join(' | ');
    if (schema.type === 'array') return typeLabel(schema.items) + '[]';
    return schema.type || 'object';
  }

  function renderSchema(schema, depth) {
    depth = depth || 0;
    var container = el('div');
    if (!schema) { container.appendChild(el('div', 'fdesc', 'any')); return container; }
    if (schema.$ref) {
      var resolved = resolveRef(schema.$ref);
      if (depth > 6 || !resolved) { container.appendChild(el('div', 'ftype', typeLabel(schema))); return container; }
      return renderSchema(resolved, depth + 1);
    }
    if (schema.oneOf || schema.anyOf) {
      container.appendChild(el('div', 'fdesc', 'One of: ' + (schema.oneOf || schema.anyOf).map(typeLabel).join(', ')));
      return container;
    }
    if (schema.type === 'array') {
      container.appendChild(el('div', 'ftype', typeLabel(schema.items) + '[]'));
      if (schema.items && (schema.items.properties || schema.items.$ref)) container.appendChild(renderSchema(schema.items, depth + 1));
      return container;
    }
    if (schema.properties) {
      var required = schema.required || [];
      var ul = el('ul');
      Object.keys(schema.properties).forEach(function (key) {
        var prop = schema.properties[key];
        var li = el('li', 'field');
        var line = el('div');
        line.appendChild(el('span', 'fname mono', key));
        line.appendChild(el('span', 'ftype', ' ' + typeLabel(prop)));
        if (required.indexOf(key) !== -1) line.appendChild(el('span', 'req', 'required'));
        li.appendChild(line);
        if (prop.description) li.appendChild(el('div', 'fdesc', prop.description));
        if (prop.default !== undefined) li.appendChild(el('div', 'fdesc', 'default: ' + JSON.stringify(prop.default)));
        var nested = prop.$ref ? resolveRef(prop.$ref) : (prop.type === 'array' ? prop.items : prop);
        if (depth < 3 && nested && nested.properties && prop !== nested) li.appendChild(renderSchema(prop, depth + 1));
        ul.appendChild(li);
      });
      container.appendChild(ul);
      return container;
    }
    container.appendChild(el('div', 'ftype', typeLabel(schema)));
    if (schema.description) container.appendChild(el('div', 'fdesc', schema.description));
    return container;
  }

  // A plausible request body built from the schema: explicit examples and
  // defaults first, then required fields only, so the sample stays small.
  function sampleFromSchema(schema, depth) {
    schema = deref(schema);
    if (!schema || depth > MAX_SAMPLE_DEPTH) return null;
    if (schema.example !== undefined) return schema.example;
    if (schema.default !== undefined) return schema.default;
    if (schema.enum && schema.enum.length) return schema.enum[0];
    if (schema.oneOf || schema.anyOf) return sampleFromSchema((schema.oneOf || schema.anyOf)[0], depth + 1);
    if (schema.type === 'array') {
      var item = sampleFromSchema(schema.items, depth + 1);
      return item == null ? [] : [item];
    }
    if (schema.properties || schema.type === 'object') {
      var out = {};
      var props = schema.properties || {};
      var keys = schema.required && schema.required.length ? schema.required : Object.keys(props).slice(0, 3);
      keys.forEach(function (k) {
        if (!props[k]) return;
        var v = sampleFromSchema(props[k], depth + 1);
        if (v !== null) out[k] = v;
      });
      return out;
    }
    if (schema.type === 'integer' || schema.type === 'number') return 1;
    if (schema.type === 'boolean') return false;
    if (schema.type === 'string') return schema.format === 'binary' ? null : 'string';
    return null;
  }

  function jsonContent(content) {
    if (!content) return null;
    var keys = Object.keys(content);
    var key = content['application/json'] ? 'application/json' : keys[0];
    return key ? { type: key, media: content[key] } : null;
  }
  function schemaFromContent(content) {
    var c = jsonContent(content);
    return c && c.media ? c.media.schema : null;
  }
  function codeClass(code) { return 'c' + String(code).charAt(0); }

  // ---- Try it ----
  function pathParamNames(path) {
    var names = [];
    path.replace(/\{([^}]+)\}/g, function (_m, name) { names.push(name); return _m; });
    return names;
  }

  function buildUrl(path, pathInputs, queryInputs) {
    var p = path.replace(/\{([^}]+)\}/g, function (_m, name) {
      var input = pathInputs[name];
      return encodeURIComponent(input ? input.value.trim() : '');
    });
    var qs = [];
    Object.keys(queryInputs).forEach(function (name) {
      var v = queryInputs[name].value.trim();
      if (v !== '') qs.push(encodeURIComponent(name) + '=' + encodeURIComponent(v));
    });
    return p + (qs.length ? '?' + qs.join('&') : '');
  }

  function shellQuote(s) { return "'" + String(s).replace(/'/g, "'\\''") + "'"; }

  function curlFor(method, url, bodyText, isMultipart, formFields) {
    var lines = ['curl -X ' + method + ' ' + shellQuote(location.origin + url), '  -H "Authorization: Bearer $API_KEY"'];
    if (isMultipart) {
      formFields.forEach(function (f) {
        lines.push('  -F ' + shellQuote(f.name + '=' + (f.file ? '@/path/to/file' : f.input.value)));
      });
    } else if (bodyText) {
      lines.push('  -H "Content-Type: application/json"');
      lines.push('  -d ' + shellQuote(bodyText));
    }
    return lines.join(' \\\n');
  }

  function prettyBody(text, contentType) {
    if (contentType && contentType.indexOf('json') !== -1) {
      try { return JSON.stringify(JSON.parse(text), null, 2); } catch (e) { return text; }
    }
    return text;
  }

  function renderTryIt(path, method, op) {
    var box = el('div', 'try');
    box.appendChild(el('h3', null, 'Try it'));

    var pathInputs = {};
    var queryInputs = {};
    pathParamNames(path).forEach(function (name) {
      var row = el('div', 'row');
      row.appendChild(el('label', 'mono', name + ' (path)'));
      var input = el('input'); input.type = 'text'; input.placeholder = name;
      row.appendChild(input); box.appendChild(row);
      pathInputs[name] = input;
    });
    (op.parameters || []).forEach(function (p) {
      if (p.in !== 'query' || pathInputs[p.name]) return;
      var row = el('div', 'row');
      row.appendChild(el('label', 'mono', p.name + (p.required ? ' *' : '')));
      var input = el('input'); input.type = 'text';
      input.placeholder = p.schema && p.schema.default !== undefined ? String(p.schema.default) : '';
      row.appendChild(input); box.appendChild(row);
      queryInputs[p.name] = input;
    });

    var content = op.requestBody ? jsonContent(op.requestBody.content) : null;
    var isMultipart = !!(content && content.type.indexOf('multipart/') === 0);
    var textarea = null;
    var formFields = [];
    if (content && isMultipart) {
      var schema = deref(content.media.schema) || {};
      Object.keys(schema.properties || {}).forEach(function (name) {
        var prop = deref(schema.properties[name]) || {};
        var row = el('div', 'row');
        row.appendChild(el('label', 'mono', name + ((schema.required || []).indexOf(name) !== -1 ? ' *' : '')));
        var input = el('input');
        var isFile = prop.format === 'binary';
        input.type = isFile ? 'file' : 'text';
        if (!isFile) { var s = sampleFromSchema(prop, 0); input.value = s == null || s === 'string' ? '' : String(s); }
        row.appendChild(input); box.appendChild(row);
        formFields.push({ name: name, input: input, file: isFile });
      });
    } else if (content) {
      var example = content.media.example !== undefined ? content.media.example : sampleFromSchema(content.media.schema, 0);
      textarea = el('textarea');
      textarea.spellcheck = false;
      textarea.value = JSON.stringify(example == null ? {} : example, null, 2);
      box.appendChild(textarea);
    }

    var actions = el('div', 'row');
    var send = el('button', null, 'Send request'); send.type = 'button';
    var curlBtn = el('button', 'ghost', 'Copy as curl'); curlBtn.type = 'button';
    var status = el('span', 'status');
    actions.appendChild(send); actions.appendChild(curlBtn); actions.appendChild(status);
    box.appendChild(actions);
    var out = el('pre', 'out hidden');
    box.appendChild(out);

    curlBtn.addEventListener('click', function () {
      var text = curlFor(method, buildUrl(path, pathInputs, queryInputs), textarea ? textarea.value : null, isMultipart, formFields);
      if (navigator.clipboard) navigator.clipboard.writeText(text).then(function () { status.textContent = 'curl copied (uses $API_KEY)'; });
      out.classList.remove('hidden');
      out.textContent = text;
    });

    send.addEventListener('click', function () {
      var key = keyInput.value.trim();
      var headers = {};
      if (key) headers.Authorization = 'Bearer ' + key;
      var init = { method: method, headers: headers };
      var wantsStream = false;
      if (textarea) {
        var raw = textarea.value.trim();
        if (raw) {
          try { wantsStream = JSON.parse(raw).stream === true; } catch (e) {
            status.textContent = 'Body is not valid JSON: ' + e.message; return;
          }
          headers['Content-Type'] = 'application/json';
          init.body = raw;
        }
      } else if (isMultipart) {
        var fd = new FormData();
        formFields.forEach(function (f) {
          if (f.file) { if (f.input.files && f.input.files[0]) fd.append(f.name, f.input.files[0]); }
          else if (f.input.value !== '') fd.append(f.name, f.input.value);
        });
        init.body = fd;
      }
      if (!key) status.textContent = 'No API key set (top right): protected endpoints will answer 401.';
      send.disabled = true;
      out.classList.remove('hidden');
      out.textContent = '';
      var started = performance.now();
      fetch(buildUrl(path, pathInputs, queryInputs), init).then(function (res) {
        var ctype = res.headers.get('content-type') || '';
        var head = 'HTTP ' + res.status + ' · ';
        if (res.body && (wantsStream || ctype.indexOf('text/event-stream') !== -1 || ctype.indexOf('ndjson') !== -1)) {
          var reader = res.body.getReader();
          var decoder = new TextDecoder();
          return (function pump() {
            return reader.read().then(function (chunk) {
              if (chunk.done) { status.textContent = head + Math.round(performance.now() - started) + ' ms · stream ended'; return; }
              out.textContent += decoder.decode(chunk.value, { stream: true });
              out.scrollTop = out.scrollHeight;
              status.textContent = head + 'streaming…';
              return pump();
            });
          })();
        }
        if (ctype.indexOf('audio/') === 0 || ctype.indexOf('image/') === 0 || ctype.indexOf('video/') === 0) {
          return res.blob().then(function (blob) {
            status.textContent = head + Math.round(performance.now() - started) + ' ms';
            out.textContent = '';
            var media = el(ctype.indexOf('image/') === 0 ? 'img' : (ctype.indexOf('audio/') === 0 ? 'audio' : 'video'));
            media.src = URL.createObjectURL(blob);
            if (media.tagName !== 'IMG') media.controls = true; else media.style.maxWidth = '100%';
            out.appendChild(media);
          });
        }
        return res.text().then(function (text) {
          status.textContent = head + Math.round(performance.now() - started) + ' ms';
          out.textContent = prettyBody(text, ctype) || '(empty body)';
        });
      }).catch(function (err) {
        status.textContent = 'Request failed';
        out.textContent = String(err && err.message ? err.message : err);
      }).then(function () { send.disabled = false; });
    });

    return box;
  }

  // ---- Page ----
  function renderOperation(path, method, op) {
    var details = el('details', 'op');
    details.dataset.search = (method + ' ' + path + ' ' + (op.summary || '') + ' ' + (op.tags || []).join(' ')).toLowerCase();
    var summary = el('summary');
    summary.appendChild(el('span', 'method m-' + method.toLowerCase(), method));
    summary.appendChild(el('span', 'path mono', path));
    if (op.summary) summary.appendChild(el('span', 'sum', op.summary));
    details.appendChild(summary);

    var body = el('div', 'body');
    var rendered = false;
    details.addEventListener('toggle', function () {
      if (!details.open || rendered) return;
      rendered = true;
      if (op.description) body.appendChild(el('p', 'opdesc', op.description));
      if (op.parameters && op.parameters.length) {
        body.appendChild(el('h3', null, 'Parameters'));
        var table = el('table', 'params');
        op.parameters.forEach(function (p) {
          var tr = el('tr');
          var td1 = el('td');
          td1.appendChild(el('span', 'fname mono', p.name));
          td1.appendChild(el('span', 'fdesc', ' (' + (p.in || 'query') + ')'));
          if (p.required) td1.appendChild(el('span', 'req', 'required'));
          var td2 = el('td');
          td2.appendChild(el('div', 'ftype', typeLabel(p.schema)));
          if (p.description) td2.appendChild(el('div', 'fdesc', p.description));
          tr.appendChild(td1); tr.appendChild(td2);
          table.appendChild(tr);
        });
        body.appendChild(table);
      }
      if (op.requestBody) {
        body.appendChild(el('h3', null, 'Request body' + (op.requestBody.required ? ' (required)' : '')));
        var box = el('div', 'schema');
        box.appendChild(renderSchema(schemaFromContent(op.requestBody.content), 0));
        body.appendChild(box);
      }
      body.appendChild(el('h3', null, 'Responses'));
      Object.keys(op.responses || {}).forEach(function (code) {
        var r = op.responses[code];
        if (r.$ref) r = resolveRef(r.$ref) || r;
        var row = el('div', 'resp');
        row.appendChild(el('span', 'code mono ' + codeClass(code), code));
        row.appendChild(el('span', 'fdesc', r.description || ''));
        body.appendChild(row);
        var respSchema = schemaFromContent(r.content);
        if (respSchema && (respSchema.$ref || respSchema.properties)) {
          var rbox = el('div', 'schema');
          rbox.style.margin = '2px 0 8px';
          rbox.appendChild(renderSchema(respSchema, 0));
          body.appendChild(rbox);
        }
      });
      body.appendChild(renderTryIt(path, method, op));
    });
    details.appendChild(body);
    return details;
  }

  function render() {
    var title = spec.info && spec.info.title ? spec.info.title : 'API';
    document.title = title + ' - API reference';
    document.getElementById('doc-title').textContent = title;
    if (spec.info && spec.info.version) document.getElementById('doc-ver').textContent = 'v' + spec.info.version;
    root.textContent = '';

    if (spec.info && spec.info.description) root.appendChild(el('p', 'desc', spec.info.description));

    var authBox = el('div', 'auth');
    authBox.appendChild(el('h2', null, 'Authentication'));
    authBox.appendChild(el('div', 'fdesc',
      'Paste an API key in the box at the top right: it is sent as "Authorization: Bearer <key>" by every "Try it" request. '
      + 'It stays in this browser tab only. Base URL for OpenAI-compatible clients: ' + location.origin + '/v1'));
    var schemes = spec.components && spec.components.securitySchemes;
    if (schemes) Object.keys(schemes).forEach(function (name) {
      var s = schemes[name];
      authBox.appendChild(el('div', 'fdesc', s.description || (s.type + (s.scheme ? ' ' + s.scheme : ''))));
    });
    root.appendChild(authBox);

    var filter = el('input', 'filter');
    filter.type = 'search';
    filter.placeholder = 'Filter endpoints (path, method, summary)…';
    root.appendChild(filter);

    var tagOrder = (spec.tags || []).map(function (t) { return t.name; });
    var groups = {};
    var order = [];
    Object.keys(spec.paths || {}).forEach(function (path) {
      var item = spec.paths[path];
      Object.keys(item).forEach(function (method) {
        var op = item[method];
        if (!op || typeof op !== 'object' || method.indexOf('x-') === 0) return;
        var tag = (op.tags && op.tags[0]) || 'Endpoints';
        if (!groups[tag]) { groups[tag] = []; order.push(tag); }
        groups[tag].push({ path: path, method: method.toUpperCase(), op: op });
      });
    });
    order.sort(function (a, b) {
      var ia = tagOrder.indexOf(a), ib = tagOrder.indexOf(b);
      return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    });

    var groupEls = [];
    order.forEach(function (tag) {
      var g = el('div', 'group');
      g.appendChild(el('h2', null, tag));
      groups[tag].forEach(function (entry) { g.appendChild(renderOperation(entry.path, entry.method, entry.op)); });
      root.appendChild(g);
      groupEls.push(g);
    });

    filter.addEventListener('input', function () {
      var q = filter.value.trim().toLowerCase();
      groupEls.forEach(function (g) {
        var visible = 0;
        g.querySelectorAll('details.op').forEach(function (d) {
          var match = !q || d.dataset.search.indexOf(q) !== -1;
          d.classList.toggle('hidden', !match);
          if (match) visible++;
        });
        g.classList.toggle('hidden', visible === 0);
      });
    });
  }

  fetch('openapi.json', { headers: { accept: 'application/json' } })
    .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json(); })
    .then(function (data) { spec = data; render(); })
    .catch(function (err) {
      root.textContent = '';
      root.appendChild(el('p', 'error', 'Failed to load the API spec: ' + err.message));
    });
})();
`;
