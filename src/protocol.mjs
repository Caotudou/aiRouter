export const canonical = (value) => JSON.stringify(value, (_, v) => {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    return Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]));
  }
  return v;
});

export function normalizeMessages(messages) {
  const source = Array.isArray(messages) ? messages : [];
  return source.map((message) => {
    const m = message && typeof message === 'object' ? message : { content: message };
    const role = typeof m.role === 'string' ? m.role : 'user';
    let content = m.content ?? null;
    if (typeof content !== 'string' && content !== null && !Array.isArray(content)) content = JSON.stringify(content);
    const out = { role, content };
    if (Array.isArray(out.content)) {
      out.content = out.content.map((part) => {
        if (part?.type === 'text' && typeof part.text === 'string') return part;
        if (part?.type === 'image_url' && typeof part.image_url?.url === 'string') return part;
        return { type: 'text', text: typeof part === 'string' ? part : JSON.stringify(part) };
      });
    }
    if (m.name !== undefined) out.name = m.name;
    if (Array.isArray(m.tool_calls)) {
      out.tool_calls = m.tool_calls;
      if (out.content === '') out.content = null;
    }
    if (role === 'tool' && m.tool_call_id !== undefined) {
      out.tool_call_id = m.tool_call_id;
    }
    return out;
  });
}

export function toolsForCodex(tools = [], choice) {
  if (!Array.isArray(tools)) tools = [];
  const names = new Map();
  const dynamicTools = tools.flatMap((t, i) => {
    if (t?.type !== 'function' || !t.function || typeof t.function !== 'object') return [];
    // Avoid collisions with Codex built-ins and Responses name restrictions.
    const name = `wb_tool_${i}`;
    const clientName = typeof t.function.name === 'string' && t.function.name ? t.function.name : `tool_${i}`;
    names.set(name, clientName);
    return [{ type: 'function', name, description: `${clientName}: ${t.function.description || ''}`, inputSchema: t.function.parameters && typeof t.function.parameters === 'object' ? t.function.parameters : { type: 'object', properties: {} } }];
  });
  return { names, dynamicTools: choice === 'none' ? [] : dynamicTools };
}

export function textContent(content) {
  if (typeof content === 'string') return content;
  return (content || []).filter(p => p.type === 'text').map(p => p.text).join('\n');
}

export function userInput(messages) {
  const input = [];
  for (const m of messages) {
    if (m.role === 'system' || m.role === 'developer') continue;
    const text = textContent(m.content);
    if (text) input.push({ type: 'text', text: m.role === 'user' ? text : `[${m.role}] ${text}`, text_elements: [] });
    if (Array.isArray(m.content)) for (const p of m.content) {
      if (p.type === 'image_url') input.push({ type: 'image', url: p.image_url.url, detail: p.image_url.detail || 'auto' });
    }
    if (m.tool_calls) input.push({ type: 'text', text: `Previous assistant tool calls: ${JSON.stringify(m.tool_calls)}`, text_elements: [] });
  }
  return input;
}

export function toolOutput(content) {
  if (typeof content === 'string' || content === null) return [{ type: 'inputText', text: content || '' }];
  if (!Array.isArray(content)) return [{ type: 'inputText', text: JSON.stringify(content) }];
  return content.map(p => {
    if (p?.type === 'text') return { type: 'inputText', text: p.text || '' };
    if (p?.type === 'image_url' && p.image_url?.url) return { type: 'inputImage', imageUrl: p.image_url.url };
    return { type: 'inputText', text: typeof p === 'string' ? p : JSON.stringify(p) };
  });
}
