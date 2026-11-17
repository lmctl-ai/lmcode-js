// The `rest` std module for lmcode-js: registration, the transport-independent dispatcher and the stdio pump.
import { LmcodeError } from '../core/errors.mjs';
import { VmObject, VOID } from '../core/values.mjs';
import { RouteTable, percentDecode } from './router.mjs';
import { encodeResponse, errorResponse, takeRequest } from './http.mjs';

export const HANDLER_INTERFACE = 'interface RestHandler(RestExchange) -> void';
export const REST_GET_INTERFACE = 'interface RestGet(RestExchange) -> void';
export const REST_POST_INTERFACE = 'interface RestPost(RestExchange) -> void';
export const REST_PUT_INTERFACE = 'interface RestPut(RestExchange) -> void';
export const REST_DELETE_INTERFACE = 'interface RestDelete(RestExchange) -> void';
export const REST_PATCH_INTERFACE = 'interface RestPatch(RestExchange) -> void';
export const REST_HEAD_INTERFACE = 'interface RestHead(RestExchange) -> void';
export const REST_OPTIONS_INTERFACE = 'interface RestOptions(RestExchange) -> void';
export const CLI_COMMAND_INTERFACE = 'interface CliCommand(RestExchange) -> void';
export const CLI_OPTION_INTERFACE = 'interface CliOption(RestExchange) -> void';

export function methodForRestInterface(iface) {
  if (iface === REST_GET_INTERFACE) return 'GET';
  if (iface === REST_POST_INTERFACE) return 'POST';
  if (iface === REST_PUT_INTERFACE) return 'PUT';
  if (iface === REST_DELETE_INTERFACE) return 'DELETE';
  if (iface === REST_PATCH_INTERFACE) return 'PATCH';
  if (iface === REST_HEAD_INTERFACE) return 'HEAD';
  if (iface === REST_OPTIONS_INTERFACE) return 'OPTIONS';
  return null;
}

export function isRestOrCliInterface(iface) {
  return iface === HANDLER_INTERFACE || methodForRestInterface(iface) !== null ||
    iface === CLI_COMMAND_INTERFACE || iface === CLI_OPTION_INTERFACE;
}

const RESERVED = new Set(['content-length', 'connection', 'transfer-encoding']);
const host = (message) => new LmcodeError('RUN_HOST', message);
const latin1 = (value) => Buffer.from(value, 'latin1');

class Exchange {
  constructor(controller, request, params, query, path) {
    this.state = controller.state;
    this.request = request; this.params = params; this.query = query; this.path = path;
    this.status = 200; this.headers = new Map(); this.body = ''; this.json = false;
  }
  requestHeader(name) {
    const wanted = name.toLowerCase();
    return this.request.headers.filter(([n]) => n.toLowerCase() === wanted).map(([, v]) => v);
  }
}

export class RestController {
  constructor(registry, options = {}) {
    this.registry = registry;
    this.input = options.input ?? process.stdin;
    this.output = options.output ?? process.stdout;
    this.maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
    this.onHandlerError = options.onHandlerError ?? ((entry, message) => process.stderr.write(`rest: handler ${entry} failed: ${message}\n`));
    this.state = { values: new Map(), counts: new Map() };
    this.table = new RouteTable();
    this._program = null; this.context = {}; this.entryIndex = new Map();
    this.autoEntryIndex = new Map();
    this.autoEntryIndices = new Set();
    this.cliOptions = new Map();
    this.configPrefix = '';
    this.autoRoutesMaterialized = false;
    this.serving = false; this.stopped = false;
    this._inControllerRun = false;
  }

  get program() { return this._program; }
  set program(p) {
    this._program = p;
    this.autoRoutesMaterialized = false;
    this.autoEntryIndex.clear();
    this.autoEntryIndices.clear();
    this.entryIndex.clear();
    this.cliOptions.clear();
  }

  beforeBodyRun(program, context) {
    if (this._inControllerRun) return false;
    this.program = program;
    this.context = context;
    this.table = new RouteTable();
    this.serving = false;
    this.stopped = false;
    this.configPrefix = '';
    return true;
  }

  /**
   * Binds `program`, runs its body, then (if the body called rest_serve and not rest_stop) serves the input stream
   * until EOF, rest_stop() or a framing error. Resolves with the body's result.
   */
  async run(program, context = {}) {
    this._inControllerRun = true;
    try {
      this.program = program; this.context = context; this.stopped = false;
      const result = program.run(context);
      if (this.serving && !this.stopped) await this.#pump();
      return result;
    } finally {
      this._inControllerRun = false;
    }
  }

  // ---- lmcode-facing operations -------------------------------------------------------------------------
  config(key, value) {
    if (this.serving) throw host('rest: routes are frozen once rest_serve has been called');
    this.state.values.set(key, value);
    if (key === 'prefix' || key === 'base_path') {
      this.configPrefix = value;
    } else if (key === 'max_body_bytes' && value !== '') {
      if (/^\d+$/.test(value) && Number(value) > 0) this.maxBodyBytes = Number(value);
    }
  }

  route(method, path, annotation) {
    if (this.serving) throw host('rest: routes are frozen once rest_serve has been called');
    this.table.add(method, path, annotation);
  }

  serve() {
    if (this.serving) throw host('rest: rest_serve already called');
    if (!this.program) throw host('rest: no program is bound (run the program through the controller)');
    this.#materializeAutoRoutes();
    this.#bind();
    this.serving = true;
  }

  /** Ends serving once the current response is written. */
  stop() { this.stopped = true; }

  #normalizedPrefix() {
    if (!this.configPrefix) return '';
    let p = this.configPrefix.startsWith('/') ? this.configPrefix : `/${this.configPrefix}`;
    while (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
    return p === '/' ? '' : p;
  }

  #materializeAutoRoutes() {
    if (this.autoRoutesMaterialized || !this.program) return;
    this.autoRoutesMaterialized = true;
    const prefix = this.#normalizedPrefix();
    const entries = this.program.entries ?? [];
    for (let i = 0; i < entries.length; i++) {
      const e = entries[i];
      if (e.iface === CLI_OPTION_INTERFACE) {
        this.cliOptions.set(e.annotation, { index: i, name: e.name });
        const stripped = e.annotation.replace(/^-+/, '');
        if (stripped) this.cliOptions.set(stripped, { index: i, name: e.name });
        this.autoEntryIndices.add(i);
        continue;
      }
      let method = null;
      let path = null;
      const ifaceMethod = methodForRestInterface(e.iface);
      if (ifaceMethod) {
        const sp = e.annotation.indexOf(' ');
        if (sp >= 0) {
          method = e.annotation.slice(0, sp);
          path = e.annotation.slice(sp + 1);
        } else if (e.annotation.startsWith('/')) {
          method = ifaceMethod;
          path = e.annotation;
        } else {
          continue;
        }
      } else if (e.iface === HANDLER_INTERFACE) {
        const sp = e.annotation.indexOf(' ');
        if (sp >= 0) {
          method = e.annotation.slice(0, sp);
          path = e.annotation.slice(sp + 1);
        } else if (e.annotation.startsWith('/')) {
          method = 'GET';
          path = e.annotation;
        } else {
          continue;
        }
      } else if (e.iface === CLI_COMMAND_INTERFACE) {
        const sp = e.annotation.indexOf(' ');
        if (sp >= 0) {
          method = e.annotation.slice(0, sp);
          path = e.annotation.slice(sp + 1);
        } else {
          method = 'GET';
          path = e.annotation;
        }
        if (!path || !path.startsWith('/')) path = `/${path}`;
      } else {
        continue;
      }
      if (prefix && !path.startsWith(prefix)) {
        path = path === '/' ? prefix : `${prefix}${path}`;
      }
      const tag = `__auto_entry_${i}`;
      this.table.add(method, path, tag);
      this.autoEntryIndex.set(tag, { index: i, name: e.name });
      this.autoEntryIndices.add(i);
    }
  }

  #ensureDispatchReady() {
    if (!this.program) return;
    this.#materializeAutoRoutes();
    if (this.entryIndex.size === 0 && this.autoEntryIndex.size > 0) {
      this.entryIndex = new Map(this.autoEntryIndex);
      const entries = this.program.entries ?? [];
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        if (!isRestOrCliInterface(e.iface) || e.iface === CLI_OPTION_INTERFACE) continue;
        if (this.autoEntryIndices.has(i)) continue;
        if (!this.entryIndex.has(e.annotation)) this.entryIndex.set(e.annotation, { index: i, name: e.name });
      }
    }
  }

  #bind() {
    if (!this.table.size) throw host('rest: no routes registered');
    const index = new Map(this.autoEntryIndex);
    const entries = this.program.entries ?? [];
    entries.forEach((entry, i) => {
      if (!isRestOrCliInterface(entry.iface) || entry.iface === CLI_OPTION_INTERFACE) return;
      if (this.autoEntryIndices.has(i)) return;
      if (index.has(entry.annotation)) throw host(`rest: duplicate annotation @${entry.annotation}`);
      index.set(entry.annotation, { index: i, name: entry.name });
    });
    for (const route of this.table.routes) {
      if (index.has(route.annotation)) continue;
      const wrong = entries.find((e) => e.annotation === route.annotation);
      if (wrong) throw host(`rest: entry ${wrong.name} must implement RestHandler(RestExchange) -> void`);
      throw host(`rest: route ${route.method} ${route.path} references missing annotation @${route.annotation}`);
    }
    this.entryIndex = index;
  }

  #callEntry(entryIndex, exchange) {
    const arg = new VmObject('RestExchange', exchange);
    if (typeof this.program.callIsolated === 'function') {
      this.program.callIsolated(entryIndex, this.context, [arg]);
    } else {
      this.program.call(entryIndex, this.context, [arg]);
    }
  }

  cli(argv) {
    if (!this.program) throw host('rest: no program is bound (run the program through the controller)');
    this.#ensureDispatchReady();

    let method = 'GET';
    let body = '';
    let methodExplicit = false;
    const positionals = [];
    const parsedOpts = [];

    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i];
      if (arg === '--') {
        const restBody = argv.slice(i + 1).join(' ');
        if (!body) body = restBody;
        break;
      }
      if (arg.length > 1 && arg.startsWith('-')) {
        let flag = arg;
        let key;
        let val = 'true';
        const eq = arg.indexOf('=');
        if (eq >= 0) {
          flag = arg.slice(0, eq);
          val = arg.slice(eq + 1);
          key = flag.startsWith('--') ? flag.slice(2) : flag.slice(1);
        } else {
          key = flag.startsWith('--') ? flag.slice(2) : flag.slice(1);
          if (i + 1 < argv.length && (!argv[i + 1] || !argv[i + 1].startsWith('-'))) {
            const next = argv[i + 1];
            const isSpecial = key === 'method' || key === 'X' || key === 'body' || key === 'd';
            const probePath = next.startsWith('/') ? next : `/${next}`;
            const nextIsRootCmd = positionals.length === 0 && !isSpecial && this.table.match('GET', probePath).status !== 404;
            if (!nextIsRootCmd) {
              val = argv[++i];
            }
          }
        }
        if (key === 'method' || key === 'X') {
          method = val.toUpperCase();
          methodExplicit = true;
        } else if (key === 'body' || key === 'd') {
          body = val;
        }
        parsedOpts.push({ flag, key, val });
      } else {
        positionals.push(arg);
      }
    }

    let path = '/';
    if (positionals.length > 0) {
      let joined = '';
      for (let i = 0; i < positionals.length; i++) {
        const seg = positionals[i];
        if (i === 0 && seg.startsWith('/')) joined = seg;
        else joined += `/${seg}`;
      }
      path = joined || '/';
    }
    const prefix = this.#normalizedPrefix();
    if (prefix && !path.startsWith(prefix)) {
      path = path === '/' ? prefix : `${prefix}${path}`;
    }

    const query = new Map();
    for (const opt of parsedOpts) {
      query.set(opt.key, opt.val);
      query.set(opt.flag, opt.val);
      this.state.values.set(opt.key, opt.val);
    }
    const exchange = new Exchange(this, { method, target: path, headers: [], body }, {}, query, path);

    for (const opt of parsedOpts) {
      const target = this.cliOptions.get(opt.flag) ?? this.cliOptions.get(opt.key);
      if (target) this.#callEntry(target.index, exchange);
    }

    if (this.stopped) return this.#response(exchange).body.toString('latin1');

    let match = this.table.match(method, path);
    if (match.status === 405 && !methodExplicit) {
      if (body && !this.table.match('POST', path).status) {
        exchange.request.method = 'POST';
        match = this.table.match('POST', path);
      } else {
        for (const cand of ['POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS', 'HEAD']) {
          const probe = this.table.match(cand, path);
          if (!probe.status) {
            exchange.request.method = cand;
            match = probe;
            break;
          }
        }
      }
    }

    if (match.status === 404) {
      if (positionals.length === 0 && exchange.body) return this.#response(exchange).body.toString('latin1');
      return errorResponse(404).body.toString('latin1');
    }
    if (match.status === 405) return errorResponse(405, [['Allow', match.allow]]).body.toString('latin1');
    const target = this.entryIndex.get(match.route.annotation);
    if (!target) return errorResponse(500).body.toString('latin1');
    exchange.params = match.params;
    try {
      this.#callEntry(target.index, exchange);
    } catch (error) {
      this.onHandlerError(target.name, error instanceof Error ? error.message : String(error));
      return errorResponse(500).body.toString('latin1');
    }
    return this.#response(exchange).body.toString('latin1');
  }

  // ---- the transport-independent core -------------------------------------------------------------------
  /** request: { method, target, headers: [[name, value]], body: Buffer } → { status, headers: [[n, v]], body: Buffer } */
  dispatch(request) {
    this.#ensureDispatchReady();
    const mark = request.target.indexOf('?');
    const rawPath = mark < 0 ? request.target : request.target.slice(0, mark);
    const queryText = mark < 0 ? '' : request.target.slice(mark + 1);
    const path = percentDecode(rawPath);
    const query = new Map();
    if (path === null) return errorResponse(400);
    if (queryText) {
      for (const pair of queryText.split('&')) {
        if (pair === '') continue;
        const eq = pair.indexOf('=');
        const key = percentDecode(eq < 0 ? pair : pair.slice(0, eq), true);
        const value = percentDecode(eq < 0 ? '' : pair.slice(eq + 1), true);
        if (key === null || value === null) return errorResponse(400);
        if (!query.has(key)) query.set(key, value);
      }
    }
    const match = this.table.match(request.method, rawPath);
    if (match.status === 404) return errorResponse(404);
    if (match.status === 405) return errorResponse(405, [['Allow', match.allow]]);
    const target = this.entryIndex.get(match.route.annotation);
    if (!target) throw host('rest: no program is serving (call rest_serve first)');
    const exchange = new Exchange(this, { ...request, body: request.body.toString('latin1') }, match.params, query, path);
    try {
      this.#callEntry(target.index, exchange);
    } catch (error) {
      this.onHandlerError(target.name, error instanceof Error ? error.message : String(error));
      return errorResponse(500);
    }
    return this.#response(exchange);
  }

  #response(x) {
    const headers = [...x.headers.values()];
    let body = latin1(x.body);
    if (x.status === 204 || x.status === 304) body = Buffer.alloc(0);
    else if (body.length && !x.headers.has('content-type')) headers.unshift(['Content-Type', 'text/plain; charset=utf-8']);
    return { status: x.status, headers, body };
  }

  async #pump() {
    let buffer = Buffer.alloc(0);
    const write = async (response, head) => {
      if (!this.output.write(encodeResponse(response, { head }))) await new Promise((resolve) => this.output.once('drain', resolve));
    };
    for await (const chunk of this.input) {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const taken = takeRequest(buffer, this.maxBodyBytes);
        if (taken.need) break;
        if (taken.fatal) { await write(errorResponse(taken.fatal), false); return; }
        buffer = taken.rest;
        await write(this.dispatch(taken.request), taken.request.method === 'HEAD');
        if (this.stopped) return;
      }
    }
  }
}

// ---- registration -------------------------------------------------------------------------------------------
const exchangeOf = (x) => { if (!x) throw host('invalid exchange'); return x; };

/** Registers the 20 `rest` signatures in `registry` and returns the controller that owns the server. */
export function registerRest(registry, options = {}) {
  const controller = new RestController(registry, options);
  registry.beforeBodyRun = (program, context) => controller.beforeBodyRun(program, context);
  const raw = { internal: true, allowOverride: true };
  const fn = (signature, callback, dryCallback = callback) => registry.fn(signature, callback, { ...raw, dry: dryCallback });
  const method = (signature, callback) => {
    const wrapped = (x, ...args) => callback(exchangeOf(x), ...args);
    return registry.method(signature, wrapped, { ...raw, dry: wrapped });
  };

  fn('fn rest_config(string, string) -> void', (k, v) => { controller.config(k, v); }, () => {});
  fn('fn rest_route(string, string, string) -> void', (m, p, a) => { controller.route(m, p, a); }, () => {});
  fn('fn rest_serve() -> void', () => { controller.serve(); }, () => {});
  fn('fn rest_stop() -> void', () => { controller.stop(); }, () => {});
  fn('fn rest_cli(StrList) -> string', (list) => {
    const items = Array.isArray(list) ? list : (list?.data?.values ?? []);
    return controller.cli(items);
  }, () => '');

  method('method RestExchange.method() -> string', (x) => x.request.method);
  method('method RestExchange.path() -> string', (x) => x.path);
  method('method RestExchange.query(string) -> string', (x, key) => x.query.get(key) ?? '');
  method('method RestExchange.has_query(string) -> bool', (x, key) => x.query.has(key));
  method('method RestExchange.param(string) -> string', (x, name) => x.params[name] ?? '');
  method('method RestExchange.header(string) -> string', (x, name) => x.requestHeader(name).join(', '));
  method('method RestExchange.has_header(string) -> bool', (x, name) => x.requestHeader(name).length > 0);
  method('method RestExchange.body() -> string', (x) => x.request.body);
  method('method RestExchange.status(int) -> void', (x, code) => {
    if (code < 200n || code > 599n) throw host(`rest: status ${code} out of range 200..599`);
    x.status = Number(code);
  });
  method('method RestExchange.set_header(string, string) -> void', (x, name, value) => {
    if (name === '' || /[\x00-\x20\x7f:]/.test(name) || /[\r\n]/.test(value)) throw host('rest: invalid response header');
    if (RESERVED.has(name.toLowerCase())) throw host(`rest: response header ${name} is managed by the server`);
    x.headers.set(name.toLowerCase(), [name, value]);
  });
  method('method RestExchange.send(string) -> void', (x, body) => { x.body = body; });
  method('method RestExchange.json(string) -> void', (x, body) => { x.body = body; x.headers.set('content-type', ['Content-Type', 'application/json']); });
  method('method RestExchange.get(string) -> string', (x, key) => x.state.values.get(key) ?? '');
  method('method RestExchange.set(string, string) -> void', (x, key, value) => { x.state.values.set(key, value); });
  method('method RestExchange.increment(string) -> int', (x, key) => {
    const next = (x.state.counts.get(key) ?? 0n) + 1n; x.state.counts.set(key, next); return next;
  });
  return controller;
}

export { VOID };
