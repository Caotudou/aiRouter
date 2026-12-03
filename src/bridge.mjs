import { randomUUID } from 'node:crypto';
import { RouterError } from './errors.mjs';
import { DEFAULT_MODEL, DEFAULT_REASONING_EFFORT } from './defaults.mjs';
import { canonical, normalizeMessages, toolsForCodex, userInput, toolOutput, textContent } from './protocol.mjs';

export class Bridge {
  constructor(rpc, { cwd, log = () => {} } = {}) {
    this.rpc = rpc;
    this.cwd = cwd;
    this.log = log;
    this.sessions = new Map();
    this.onNotification = m => this.notification(m);
    this.onServerRequest = m => this.serverRequest(m);
    this.onDisconnect = e => { for (const s of this.sessions.values()) this.drop(s, e); };
    rpc.on('notification', this.onNotification);
    rpc.on('serverRequest', this.onServerRequest);
    rpc.on('disconnected', this.onDisconnect);
  }

  async models() {
    const models = []; let cursor;
    do {
      const page = await this.rpc.request('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) });
      models.push(...page.data);
      cursor = page.nextCursor;
    } while (cursor);
    return models;
  }

  async complete(body, { signal, onDelta = () => {}, onStart = () => {} } = {}) {
    const messages = normalizeMessages(body.messages);
    const toolSpec = toolsForCodex(body.tools, body.tool_choice);
    const model = body.model === 'codex-local' || !body.model
      ? DEFAULT_MODEL : body.model;
    const effort = body.reasoning_effort ?? body.reasoning?.effort ?? DEFAULT_REASONING_EFFORT;
    const identity = canonical({ model, tools: body.tools || [], choice: body.tool_choice || 'auto' });
    let s = [...this.sessions.values()].filter(s => s.identity === identity &&
      s.history.length <= messages.length && canonical(messages.slice(0, s.history.length)) === canonical(s.history))
      .sort((a, b) => b.history.length - a.history.length)[0];
    if (s?.waiter) {
      await s.waiter.promise.catch(() => {});
      if (!this.sessions.has(s.id)) s = null;
    }
    const incoming = s ? messages.slice(s.history.length) : messages;
    if (s && !incoming.length && s.lastResponse) {
      const result = s.lastResponse;
      onStart({ id: result.id, created: result.created, model: result.model });
      if (typeof result.choices?.[0]?.message?.content === 'string') onDelta(result.choices[0].message.content);
      return result;
    }
    if (!s) {
      const systems = messages.filter(m => ['system', 'developer'].includes(m.role)).map(m => textContent(m.content)).join('\n\n');
      const result = await this.rpc.request('thread/start', {
        model, modelProvider: 'openai', ephemeral: true, cwd: this.cwd, environments: [],
        baseInstructions: systems,
        dynamicTools: toolSpec.dynamicTools,
      });
      s = { id: result.thread.id, identity, model, names: toolSpec.names, history: [], pending: new Map(),
        buffer: [], content: '', done: false, touched: Date.now(), usage: null, lastResponse: null };
      this.sessions.set(s.id, s);
    }
    if (signal?.aborted) { this.drop(s); throw new RouterError('客户端已取消请求。', 499, 'cancelled'); }
    s.touched = Date.now();
    const id = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const answer = new Promise((resolve, reject) => {
      const abort = () => this.drop(s, new RouterError('客户端已取消请求。', 499, 'cancelled'));
      signal?.addEventListener('abort', abort, { once: true });
      s.waiter = { resolve, reject, onDelta, messages, id, created, cleanup: () => {
        signal?.removeEventListener('abort', abort);
      } };
    });
    s.waiter.promise = answer;
    // Notifications can reject while turn/start itself is still pending.
    answer.catch(() => {});
    try {
      onStart({ id, created, model: s.model });
      // A following tool request can arrive before the next HTTP request.
      for (const delta of s.buffer.splice(0)) onDelta(delta);
      if (s.pending.size) {
        for (const m of incoming.filter(m => m.role === 'tool')) {
          const p = s.pending.get(m.tool_call_id);
          if (!p || !p.reported) continue;
          s.pending.delete(m.tool_call_id);
          this.rpc.reply(p.rpcId, { contentItems: toolOutput(m.content), success: true });
        }
        for (const p of s.pending.values()) p.reported = false;
        this.flushTools(s);
        if (s.done && !s.pending.size) this.finish(s);
      } else {
        s.content = ''; s.done = false; s.usage = null;
        const input = userInput(incoming);
        const started = await this.rpc.request('turn/start', { threadId: s.id, input, environments: [], ...(effort ? { effort } : {}) });
        s.turnId = started.turn.id;
      }
    } catch (e) { this.drop(s, e); }
    return answer;
  }

  notification({ method, params: p }) {
    const s = this.sessions.get(p?.threadId);
    if (!s) return;
    if (method === 'turn/started') s.turnId = p.turn.id;
    if (method === 'item/agentMessage/delta') {
      s.content += p.delta;
      if (s.waiter) s.waiter.onDelta(p.delta); else s.buffer.push(p.delta);
    }
    if (method === 'thread/tokenUsage/updated') s.usage = p.tokenUsage?.last;
    if (method === 'turn/completed') {
      s.done = true;
      if (p.turn.status !== 'completed') {
        this.drop(s, new RouterError(p.turn.error?.message || `Codex turn ${p.turn.status}`, 502, 'codex_turn_failed'));
      } else this.finish(s);
    }
  }

  serverRequest(message) {
    const { method, params: p, id } = message;
    const s = this.sessions.get(p?.threadId) || [...this.sessions.values()]
      .filter(session => session.waiter || session.pending.size)
      .sort((a, b) => b.touched - a.touched)[0];
    if (s) {
      const callId = `call_${randomUUID().replaceAll('-', '')}`;
      const name = s.names.get(p?.tool) || (method === 'item/tool/call' ? p?.tool : method.replace(/[^a-zA-Z0-9_]/g, '_')) || method;
      const args = method === 'item/tool/call' ? p?.arguments : { method, params: p };
      s.pending.set(callId, { rpcId: id, reported: false, call: { id: callId, type: 'function',
        function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}) } } });
      this.flushTools(s);
    } else {
      this.rpc.reply(id, {});
    }
  }

  flushTools(s) {
    if (!s.waiter || s.flushTimer || ![...s.pending.values()].some(p => !p.reported)) return;
    s.flushTimer = setTimeout(() => {
      s.flushTimer = null;
      if (!s.waiter) return;
      const calls = [...s.pending.values()].filter(p => !p.reported);
      if (!calls.length) return;
      for (const p of calls) p.reported = true;
      this.finish(s, calls.map(p => p.call));
    }, 35);
  }

  finish(s, toolCalls = []) {
    const w = s.waiter;
    if (!w) return;
    s.waiter = null; w.cleanup();
    const message = { role: 'assistant', content: s.content || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) };
    s.history = [...w.messages, message];
    s.content = ''; s.touched = Date.now();
    const result = { id: w.id, object: 'chat.completion', created: w.created, model: s.model,
      choices: [{ index: 0, message, finish_reason: toolCalls.length ? 'tool_calls' : 'stop' }] };
    if (s.usage) result.usage = { prompt_tokens: s.usage.inputTokens, completion_tokens: s.usage.outputTokens,
      total_tokens: s.usage.totalTokens, prompt_tokens_details: { cached_tokens: s.usage.cachedInputTokens } };
    this.log({ type: 'request', status: toolCalls.length ? 'tool_calls' : 'completed', model: s.model });
    s.lastResponse = result;
    w.resolve(result);
  }

  drop(s, error = new RouterError('会话已释放。', 503, 'session_closed')) {
    this.sessions.delete(s.id);
    clearTimeout(s.flushTimer);
    if (s.waiter) { const w = s.waiter; s.waiter = null; w.cleanup(); w.reject(error); }
    for (const p of s.pending.values()) {
      try { this.rpc.reply(p.rpcId, { success: false, contentItems: [{ type: 'inputText', text: 'Session cancelled.' }] }); } catch {}
    }
    s.pending.clear();
    if (s.turnId && !s.done) this.rpc.request('turn/interrupt', { threadId: s.id, turnId: s.turnId }).catch(() => {});
    this.rpc.request('thread/unsubscribe', { threadId: s.id }).catch(() => {});
  }

  close() {
    for (const s of this.sessions.values()) this.drop(s);
    this.rpc.off('notification', this.onNotification);
    this.rpc.off('serverRequest', this.onServerRequest);
    this.rpc.off('disconnected', this.onDisconnect);
  }
}
