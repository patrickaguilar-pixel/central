/**
 * Conector MCP da Central — deixa o Claude listar, criar e editar tarefas.
 * Segurança:
 *  - OAuth 2.1 (PKCE) sem banco: códigos e tokens são blobs criptografados (AES-GCM, chave ENC_KEY).
 *  - Login com a conta Google via Firebase Auth; só o UID em ALLOWED_UID é aceito.
 *  - O acesso ao Firestore usa o token DO PRÓPRIO USUÁRIO (as regras do Firestore continuam valendo).
 *  - Só aceita retorno para os endereços de callback do Claude.
 *  - Áreas com senha ficam fora (a não ser as listadas em LIBERAR_AREAS).
 *  - Não existe ferramenta de excluir: "excluir" = status Cancelada.
 */
import FB from '../src/firebase.json';

const PROJECT = FB.projectId;
const ALLOWED_REDIRECTS = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
];
const AT_TTL = 3600, RT_TTL = 90 * 86400, CODE_TTL = 300;

/* ---------------- utilidades ---------------- */
const enc = new TextEncoder(), dec = new TextDecoder();
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = s => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return Uint8Array.from(atob(s), c => c.charCodeAt(0)); };
const json = (o, status = 200, extra = {}) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS, ...extra } });
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type, mcp-protocol-version, mcp-session-id', 'access-control-allow-methods': 'GET, POST, OPTIONS', 'access-control-expose-headers': 'www-authenticate, mcp-session-id' };
const now = () => Math.floor(Date.now() / 1000);

let _key;
async function key(env) {
  if (_key) return _key;
  if (!env.ENC_KEY) throw new Error('ENC_KEY ausente');
  _key = await crypto.subtle.importKey('raw', Uint8Array.from(atob(env.ENC_KEY), c => c.charCodeAt(0)), 'AES-GCM', false, ['encrypt', 'decrypt']);
  return _key;
}
async function seal(env, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await key(env), enc.encode(JSON.stringify(obj)));
  const out = new Uint8Array(12 + ct.byteLength); out.set(iv); out.set(new Uint8Array(ct), 12);
  return b64u(out);
}
async function open(env, tok, type) {
  try {
    const raw = unb64u(tok);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12) }, await key(env), raw.slice(12));
    const o = JSON.parse(dec.decode(pt));
    if (o.t !== type || !o.exp || o.exp < now()) return null;
    return o;
  } catch (e) { return null; }
}
const sha256b64u = async s => b64u(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------------- Firebase: troca do refresh token ---------------- */
const idCache = new Map();
async function firebaseIdToken(rt) {
  const c = idCache.get(rt);
  if (c && c.exp > Date.now() + 60000) return c;
  const r = await fetch('https://securetoken.googleapis.com/v1/token?key=' + FB.apiKey, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(rt),
  });
  if (!r.ok) throw { code: 'auth', message: 'A sessão do Google expirou. Desconecte e conecte de novo o conector Central no Claude.' };
  const j = await r.json();
  const o = { idToken: j.id_token, uid: j.user_id, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  idCache.set(rt, o);
  return o;
}

/* ---------------- Firestore REST ---------------- */
const FS = `https://firestore.googleapis.com/v1/projects/${PROJECT}/databases/(default)/documents`;
function toFs(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(toFs) } };
  if (typeof v === 'object') { const f = {}; for (const k in v) if (v[k] !== undefined) f[k] = toFs(v[k]); return { mapValue: { fields: f } }; }
  return { stringValue: String(v) };
}
function fromFs(v) {
  if (!v) return null;
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('stringValue' in v) return v.stringValue;
  if ('timestampValue' in v) return Date.parse(v.timestampValue);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromFs);
  if ('mapValue' in v) { const o = {}; const f = v.mapValue.fields || {}; for (const k in f) o[k] = fromFs(f[k]); return o; }
  return null;
}
const docToObj = d => { const o = {}; const f = d.fields || {}; for (const k in f) o[k] = fromFs(f[k]); return o; };
async function fsReq(sess, path, opt = {}) {
  const tk = await firebaseIdToken(sess.rt);
  const r = await fetch(FS + path, { ...opt, headers: { authorization: 'Bearer ' + tk.idToken, 'content-type': 'application/json' } });
  if (r.status === 404) return null;
  if (!r.ok) { let m = ''; try { m = (await r.json()).error.message; } catch (e) {} throw { code: 'fs', message: 'Erro no banco da Central: ' + (m || r.status) }; }
  return r.json();
}
const base = sess => `/users/${sess.uid}`;
async function loadSettings(sess) { const d = await fsReq(sess, base(sess) + '/config/settings'); return d ? docToObj(d) : {}; }
async function loadItems(sess) {
  const out = []; let page = '';
  for (let i = 0; i < 20; i++) {
    const j = await fsReq(sess, base(sess) + '/items?pageSize=300' + (page ? '&pageToken=' + encodeURIComponent(page) : ''));
    if (!j) break;
    (j.documents || []).forEach(d => { const o = docToObj(d); o.id = d.name.split('/').pop(); out.push(o); });
    if (!j.nextPageToken) break; page = j.nextPageToken;
  }
  return out;
}
async function saveItem(sess, it) {
  const data = { ...it }; delete data.id;
  const fields = {}; for (const k in data) if (data[k] !== undefined) fields[k] = toFs(data[k]);
  await fsReq(sess, base(sess) + '/items/' + encodeURIComponent(it.id), { method: 'PATCH', body: JSON.stringify({ fields }) });
}

/* ---------------- regras da Central ---------------- */
const STATUS = { inbox: 'Caixa de entrada', todo: 'A fazer', doing: 'Em andamento', waiting: 'Pendência', approval: 'Para aprovação', done: 'Finalizada', cancelled: 'Cancelada' };
const PRIO = { 0: 'Nenhuma', 1: 'Alta', 2: 'Média', 3: 'Baixa' };
const KINDS = { dev: 'Andamento', question: 'Dúvida', reminder: 'Lembrete', decision: 'Decisão', third: 'Terceiros', obs: 'Observação', link: 'Link' };
const norm = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
function parseStatus(s) {
  if (s == null) return undefined; const n = norm(s);
  for (const k in STATUS) if (n === k || n === norm(STATUS[k])) return k;
  const alias = { 'concluida': 'done', 'concluido': 'done', 'finalizado': 'done', 'feito': 'done', 'aguardando': 'waiting', 'pendente': 'waiting', 'aprovacao': 'approval', 'entrada': 'inbox', 'fazer': 'todo', 'andamento': 'doing', 'cancelado': 'cancelled', 'excluir': 'cancelled', 'excluida': 'cancelled' };
  if (alias[n]) return alias[n];
  throw { code: 'arg', message: 'Status inválido: ' + s + '. Use: ' + Object.values(STATUS).join(', ') };
}
function parsePrio(p) {
  if (p == null) return undefined; const n = norm(p);
  const m = { alta: 1, '1': 1, media: 2, '2': 2, baixa: 3, '3': 3, nenhuma: 0, sem: 0, '0': 0, normal: 2 };
  if (n in m) return m[n];
  throw { code: 'arg', message: 'Prioridade inválida: ' + p + '. Use Alta, Média, Baixa ou Nenhuma.' };
}
function parseDate(d, campo) {
  if (d === null || d === '') return null; if (d === undefined) return undefined;
  const s = String(d).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})$/); if (m) return s;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/); if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  throw { code: 'arg', message: `${campo} inválido (${s}). Use AAAA-MM-DD.` };
}
function parseTime(t) {
  if (t === null || t === '') return null; if (t === undefined) return undefined;
  const m = String(t).trim().match(/^(\d{1,2})[:h](\d{2})?$/);
  if (!m || +m[1] > 23 || +(m[2] || 0) > 59) throw { code: 'arg', message: 'Horário inválido: ' + t + '. Use HH:MM.' };
  return m[1].padStart(2, '0') + ':' + (m[2] || '00');
}
function ctx(settings, env) {
  const areas = Array.isArray(settings.areas) ? settings.areas : [];
  const hasPin = !!(settings.pin && settings.pin.hash);
  const liberadas = String(env.LIBERAR_AREAS || '').split(',').map(s => s.trim()).filter(Boolean);
  const byId = id => areas.find(a => a.id === id);
  const lockRoot = a => { if (!a || !hasPin) return null; const p = a.parent ? byId(a.parent) : null; if (p && p.locked) return p.id; return a.locked ? a.id : null; };
  const locked = a => { const k = lockRoot(a); return !!k && !liberadas.includes(k); };
  const label = a => { if (!a) return 'Sem área'; const p = a.parent ? byId(a.parent) : null; return p ? p.name + ' › ' + a.name : a.name; };
  const find = q => { if (!q) return null; const n = norm(q).replace(/^#/, ''); const last = n.split(/[›>/]/).pop().trim();
    return areas.find(a => a.id === q) || areas.find(a => norm(a.name) === last) || areas.find(a => norm(label(a)) === n) || areas.find(a => norm(a.name).startsWith(last)) || null; };
  return { areas, byId, locked, label, find, hidden: it => locked(byId(it.area)) };
}
const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function brief(it, c) {
  return { id: it.id, titulo: it.title || '', tipo: it.type === 'note' ? 'anotação' : 'tarefa', area: c.label(c.byId(it.area)), status: STATUS[it.status] || it.status,
    prioridade: PRIO[it.priority || 0], prazo_inicial: it.start || null, prazo_final: it.due || null, horario: it.dueTime || null,
    aprovador: it.approver || null, observacao: it.notes ? String(it.notes).slice(0, 280) : '', finalizada_em: it.completedAt ? new Date(it.completedAt).toISOString() : null,
    atualizada_em: it.updatedAt ? new Date(it.updatedAt).toISOString() : null };
}
const logEntry = (kind, text, extra = {}) => ({ id: newId(), kind, text, at: Date.now(), ...extra });

/* ---------------- ferramentas ---------------- */
const STATUS_DESC = 'Um de: ' + Object.values(STATUS).join(', ') + '.';
const TOOLS = [
  { name: 'listar_areas', description: 'Lista as áreas e subáreas da Central (áreas com senha não aparecem).', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } },
  { name: 'listar_tarefas', description: 'Lista tarefas da Central com filtros. Por padrão mostra só as abertas (sem Finalizadas e Canceladas).', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: {
      area: { type: 'string', description: 'Nome ou id da área/subárea (inclui subáreas).' },
      status: { type: 'string', description: STATUS_DESC },
      busca: { type: 'string', description: 'Texto para procurar no título e na observação.' },
      prazo_ate: { type: 'string', description: 'Só tarefas com prazo final até esta data (AAAA-MM-DD).' },
      incluir_finalizadas: { type: 'boolean', description: 'Incluir Finalizadas e Canceladas.' },
      limite: { type: 'integer', description: 'Máximo de resultados (padrão 50, máx. 200).' } } } },
  { name: 'ver_tarefa', description: 'Mostra todos os detalhes de uma tarefa, incluindo as anotações.', annotations: { readOnlyHint: true },
    inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
  { name: 'criar_tarefa', description: 'Cria uma tarefa na Central.',
    inputSchema: { type: 'object', properties: {
      titulo: { type: 'string' }, area: { type: 'string', description: 'Nome ou id da área/subárea. Sem área, vai para a Caixa de entrada.' },
      status: { type: 'string', description: STATUS_DESC + ' Padrão: A fazer (ou Caixa de entrada se não houver área).' },
      prioridade: { type: 'string', description: 'Alta, Média, Baixa ou Nenhuma.' },
      prazo_inicial: { type: 'string', description: 'AAAA-MM-DD' }, prazo_final: { type: 'string', description: 'AAAA-MM-DD' },
      horario: { type: 'string', description: 'HH:MM (horário do prazo final).' },
      observacao: { type: 'string', description: 'Observação geral da tarefa.' },
      aprovador: { type: 'string', description: 'Obrigatório quando o status é Para aprovação (nome da pessoa, sem @).' } }, required: ['titulo'] } },
  { name: 'editar_tarefa', description: 'Edita uma tarefa: só os campos enviados mudam. Para limpar uma data, envie "" (vazio). Para "excluir", mude o status para Cancelada (nada é apagado).', annotations: { destructiveHint: false },
    inputSchema: { type: 'object', properties: {
      id: { type: 'string' }, titulo: { type: 'string' }, area: { type: 'string' }, status: { type: 'string', description: STATUS_DESC },
      prioridade: { type: 'string' }, prazo_inicial: { type: 'string' }, prazo_final: { type: 'string' }, horario: { type: 'string' },
      observacao: { type: 'string', description: 'Substitui a observação geral.' }, aprovador: { type: 'string' } }, required: ['id'] } },
  { name: 'adicionar_anotacao', description: 'Adiciona uma anotação na aba Anotações de uma tarefa.',
    inputSchema: { type: 'object', properties: {
      id: { type: 'string', description: 'Id da tarefa.' }, texto: { type: 'string' },
      tipo: { type: 'string', description: 'Um de: ' + Object.values(KINDS).join(', ') + '. Padrão: Andamento.' },
      data: { type: 'string', description: 'Opcional (AAAA-MM-DD), para Lembrete.' } }, required: ['id', 'texto'] } },
];

async function callTool(name, a, sess, env) {
  a = a || {};
  const [settings, items] = await Promise.all([loadSettings(sess), name === 'listar_areas' ? Promise.resolve([]) : loadItems(sess)]);
  const c = ctx(settings, env);
  const getItem = id => { const it = items.find(x => x.id === id); if (!it || c.hidden(it)) throw { code: 'arg', message: 'Tarefa não encontrada (ou está numa área com senha): ' + id }; return it; };
  const areaArg = q => { if (q == null) return undefined; if (q === '') return null; const ar = c.find(q); if (!ar) throw { code: 'arg', message: 'Área não encontrada: ' + q + '. Use listar_areas.' }; if (c.locked(ar)) throw { code: 'arg', message: 'A área "' + ar.name + '" tem senha e não está liberada para o Claude.' }; return ar.id; };

  if (name === 'listar_areas') {
    return { areas: c.areas.filter(x => !c.locked(x)).map(x => ({ id: x.id, nome: x.name, caminho: c.label(x), icone: x.icon || null, subarea_de: x.parent ? (c.byId(x.parent) || {}).name || x.parent : null })) };
  }
  if (name === 'listar_tarefas') {
    let L = items.filter(it => !c.hidden(it) && it.type !== 'note');
    if (!a.incluir_finalizadas) L = L.filter(it => it.status !== 'done' && it.status !== 'cancelled');
    if (a.area) { const id = areaArg(a.area); L = L.filter(it => it.area === id || (c.byId(it.area) || {}).parent === id); }
    if (a.status) { const s = parseStatus(a.status); L = L.filter(it => it.status === s); }
    if (a.busca) { const q = norm(a.busca); L = L.filter(it => norm(it.title).includes(q) || norm(it.notes).includes(q)); }
    if (a.prazo_ate) { const d = parseDate(a.prazo_ate, 'prazo_ate'); L = L.filter(it => it.due && it.due <= d); }
    L.sort((x, y) => (x.due || '9999') < (y.due || '9999') ? -1 : (x.due || '9999') > (y.due || '9999') ? 1 : (y.updatedAt || 0) - (x.updatedAt || 0));
    const lim = Math.min(Math.max(parseInt(a.limite) || 50, 1), 200);
    return { total: L.length, mostrando: Math.min(L.length, lim), tarefas: L.slice(0, lim).map(it => brief(it, c)) };
  }
  if (name === 'ver_tarefa') {
    const it = getItem(a.id);
    return { ...brief(it, c), observacao: it.notes || '', anotacoes: (Array.isArray(it.log) ? it.log : []).sort((x, y) => (x.at || 0) - (y.at || 0)).map(l => ({ tipo: KINDS[l.kind] || l.kind, texto: l.text, data: l.date || null, feito: !!l.done, em: l.at ? new Date(l.at).toISOString() : null })) };
  }
  if (name === 'criar_tarefa') {
    const title = String(a.titulo || '').trim(); if (!title) throw { code: 'arg', message: 'Informe o título.' };
    const area = areaArg(a.area) ?? null;
    const status = parseStatus(a.status) || (area ? 'todo' : 'inbox');
    if (status === 'approval' && !a.aprovador) throw { code: 'arg', message: 'Para aprovação precisa do aprovador.' };
    const t = Date.now();
    const it = { id: newId(), type: 'task', title, notes: a.observacao ? String(a.observacao) : '', area, status, priority: parsePrio(a.prioridade) ?? 0,
      start: parseDate(a.prazo_inicial, 'prazo_inicial') ?? null, due: parseDate(a.prazo_final, 'prazo_final') ?? null, dueTime: parseTime(a.horario) ?? null,
      subtasks: [], createdAt: t, updatedAt: t, log: [logEntry('obs', 'Criada pelo Claude (conector).')] };
    if (status === 'approval') { it.approver = String(a.aprovador).replace(/^@/, ''); it.approvalAt = t; }
    if (status === 'done') it.completedAt = t;
    await saveItem(sess, it);
    return { ok: true, criada: brief(it, c) };
  }
  if (name === 'editar_tarefa') {
    const it = { ...getItem(a.id) }; const mud = [];
    const set = (k, v, label) => { if (v === undefined) return; if (JSON.stringify(it[k] ?? null) === JSON.stringify(v)) return; it[k] = v; mud.push(label); };
    if (a.titulo !== undefined) { const t = String(a.titulo).trim(); if (!t) throw { code: 'arg', message: 'O título não pode ficar vazio.' }; set('title', t, 'título'); }
    set('area', areaArg(a.area), 'área');
    set('priority', parsePrio(a.prioridade), 'prioridade');
    set('start', parseDate(a.prazo_inicial, 'prazo_inicial'), 'prazo inicial');
    set('due', parseDate(a.prazo_final, 'prazo_final'), 'prazo final');
    set('dueTime', parseTime(a.horario), 'horário');
    if (a.observacao !== undefined) set('notes', String(a.observacao), 'observação');
    if (a.aprovador !== undefined) set('approver', String(a.aprovador).replace(/^@/, '') || null, 'aprovador');
    const s = parseStatus(a.status);
    if (s !== undefined && s !== it.status) {
      if (s === 'approval' && !it.approver) throw { code: 'arg', message: 'Para aprovação precisa do aprovador.' };
      it.status = s; mud.push('status → ' + STATUS[s]);
      if (s === 'done') it.completedAt = Date.now(); else if (it.completedAt) it.completedAt = null;
      if (s === 'approval') it.approvalAt = Date.now();
    }
    if (!mud.length) return { ok: true, sem_mudancas: true, tarefa: brief(it, c) };
    it.updatedAt = Date.now();
    it.log = [...(Array.isArray(it.log) ? it.log : []), logEntry('obs', 'Editada pelo Claude (conector): ' + mud.join(', ') + '.')];
    await saveItem(sess, it);
    return { ok: true, mudou: mud, tarefa: brief(it, c) };
  }
  if (name === 'adicionar_anotacao') {
    const it = { ...getItem(a.id) }; const texto = String(a.texto || '').trim(); if (!texto) throw { code: 'arg', message: 'Texto vazio.' };
    let kind = 'dev'; if (a.tipo) { const n = norm(a.tipo); kind = Object.keys(KINDS).find(k => k === n || norm(KINDS[k]) === n); if (!kind) throw { code: 'arg', message: 'Tipo inválido. Use: ' + Object.values(KINDS).join(', ') }; }
    const extra = {}; const d = parseDate(a.data, 'data'); if (d) extra.date = d;
    it.log = [...(Array.isArray(it.log) ? it.log : []), logEntry(kind, texto + ' — via Claude', extra)];
    it.updatedAt = Date.now();
    await saveItem(sess, it);
    return { ok: true, tarefa: it.title, anotacao: { tipo: KINDS[kind], texto } };
  }
  throw { code: 'arg', message: 'Ferramenta desconhecida: ' + name };
}

/* ---------------- MCP (JSON-RPC sobre HTTP, sem estado) ---------------- */
async function handleMcp(req, env, sess) {
  let msg; try { msg = await req.json(); } catch (e) { return json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, 400); }
  const one = async m => {
    if (!m || m.jsonrpc !== '2.0') return { jsonrpc: '2.0', id: m && m.id || null, error: { code: -32600, message: 'Invalid Request' } };
    if (m.id === undefined) return null; // notificação
    const ok = result => ({ jsonrpc: '2.0', id: m.id, result });
    switch (m.method) {
      case 'initialize': return ok({ protocolVersion: (m.params && m.params.protocolVersion) || '2025-06-18', capabilities: { tools: { listChanged: false } },
        serverInfo: { name: 'central', title: 'Central', version: '1.0.0' },
        instructions: 'Ferramentas da Central do Patrick (tarefas, áreas e prazos). Datas no formato AAAA-MM-DD, fuso America/Sao_Paulo. Antes de criar em uma área, use listar_areas. Não há exclusão: para remover, mude o status para Cancelada.' });
      case 'ping': return ok({});
      case 'tools/list': return ok({ tools: TOOLS });
      case 'tools/call': {
        try { const r = await callTool(m.params.name, m.params.arguments, sess, env);
          return ok({ content: [{ type: 'text', text: JSON.stringify(r, null, 1) }], structuredContent: r }); }
        catch (e) { return ok({ isError: true, content: [{ type: 'text', text: (e && e.message) || String(e) }] }); }
      }
      default: return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } };
    }
  };
  if (Array.isArray(msg)) { const out = (await Promise.all(msg.map(one))).filter(Boolean); return out.length ? json(out) : new Response(null, { status: 202, headers: CORS }); }
  const out = await one(msg);
  return out ? json(out) : new Response(null, { status: 202, headers: CORS });
}

/* ---------------- OAuth ---------------- */
function authPage(origin, p, err) {
  const cfg = JSON.stringify({ apiKey: FB.apiKey, authDomain: FB.authDomain, projectId: FB.projectId, appId: FB.appId });
  return `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Conectar a Central ao Claude</title>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:radial-gradient(1200px 600px at 50% -10%,#1a2440 0%,#0c0f15 60%);color:#e8ebf3;font:15px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;padding:24px;box-sizing:border-box}
.b{width:min(420px,100%);background:#131721;border:1px solid #2b3343;border-radius:18px;padding:28px;text-align:center}
.l{width:56px;height:56px;border-radius:16px;background:#3f74f6;display:grid;place-items:center;margin:0 auto 10px;color:#fff;font-size:26px}
h1{font-size:21px;margin:6px 0}p{color:#9ba4b6;margin:6px 0 14px}ul{text-align:left;color:#9ba4b6;font-size:13.5px;padding-left:18px;margin:0 0 18px}
button{width:100%;height:48px;border-radius:12px;border:0;background:#3f74f6;color:#fff;font-weight:700;font-size:15px;cursor:pointer}button:disabled{opacity:.6}
.m{min-height:20px;color:#ff6b7a;font-size:13px;margin-top:10px}</style>
<script src="https://www.gstatic.com/firebasejs/10.14.1/firebase-app-compat.js"></script><script src="https://www.gstatic.com/firebasejs/10.14.1/firebase-auth-compat.js"></script></head>
<body><div class="b"><div class="l">✓</div><h1>Conectar a Central ao Claude</h1>
<p>O Claude vai poder <b>ver, criar e editar</b> suas tarefas.</p>
<ul><li>Áreas com senha ficam de fora.</li><li>Nada é apagado: "excluir" vira Cancelada.</li><li>Você pode desconectar quando quiser em Claude → Conectores.</li></ul>
<button id="go">Entrar com Google e permitir</button><div class="m" id="m">${esc(err || '')}</div></div>
<script>
const P=${JSON.stringify(p)};
firebase.initializeApp(${cfg});
const prov=new firebase.auth.GoogleAuthProvider(); prov.setCustomParameters({prompt:'select_account'});
document.getElementById('go').onclick=async()=>{
  const b=document.getElementById('go'), m=document.getElementById('m'); b.disabled=true; m.textContent='';
  try{ const r=await firebase.auth().signInWithPopup(prov);
    const res=await fetch('${origin}/authorize/complete',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...P,refresh:r.user.refreshToken})});
    const j=await res.json(); if(j.redirect){ m.style.color='#3ddc97'; m.textContent='Pronto! Voltando para o Claude…'; location.href=j.redirect; } else { m.textContent=j.error||'Não autorizado.'; b.disabled=false; }
  }catch(e){ m.textContent='Não foi possível entrar: '+(e.code||e.message); b.disabled=false; }
};
</script></body></html>`;
}
const html = (s, status = 200) => new Response(s, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer' } });
const oauthErr = (error, desc, status = 400) => json({ error, error_description: desc }, status);

export default {
  async fetch(req, env) {
    const url = new URL(req.url), origin = url.origin, path = url.pathname.replace(/\/+$/, '') || '/';
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      if (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')
        return json({ resource: origin + '/mcp', authorization_servers: [origin], bearer_methods_supported: ['header'], resource_name: 'Central' });
      if (path === '/.well-known/oauth-authorization-server' || path === '/.well-known/openid-configuration')
        return json({ issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token', registration_endpoint: origin + '/register',
          response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'], client_id_metadata_document_supported: true, scopes_supported: ['central'] });

      if (path === '/register' && req.method === 'POST') {
        let b = {}; try { b = await req.json(); } catch (e) {}
        const ru = Array.isArray(b.redirect_uris) ? b.redirect_uris : [];
        if (!ru.length || ru.some(u => !ALLOWED_REDIRECTS.includes(u))) return oauthErr('invalid_redirect_uri', 'Só o Claude pode usar este conector.');
        return json({ client_id: 'claude-' + b64u(crypto.getRandomValues(new Uint8Array(9))), client_id_issued_at: now(), redirect_uris: ru,
          token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], client_name: b.client_name || 'Claude' }, 201);
      }

      if (path === '/authorize' && req.method === 'GET') {
        const q = Object.fromEntries(url.searchParams);
        if (!ALLOWED_REDIRECTS.includes(q.redirect_uri)) return html('<p style="font-family:sans-serif">Endereço de retorno não permitido. Este conector só funciona com o Claude.</p>', 400);
        if (q.response_type !== 'code' || !q.code_challenge || (q.code_challenge_method || 'S256') !== 'S256') return html('<p style="font-family:sans-serif">Pedido de autorização inválido (PKCE S256 obrigatório).</p>', 400);
        return html(authPage(origin, { client_id: q.client_id || '', redirect_uri: q.redirect_uri, state: q.state || '', code_challenge: q.code_challenge }));
      }
      if (path === '/authorize/complete' && req.method === 'POST') {
        const b = await req.json();
        if (!ALLOWED_REDIRECTS.includes(b.redirect_uri) || !b.code_challenge || !b.refresh) return json({ error: 'Pedido inválido.' }, 400);
        let tk; try { tk = await firebaseIdToken(b.refresh); } catch (e) { return json({ error: 'Não consegui confirmar sua conta Google.' }, 401); }
        if (!env.ALLOWED_UID || tk.uid !== env.ALLOWED_UID) return json({ error: 'Esta conta Google não tem permissão para conectar a Central.' }, 403);
        const code = await seal(env, { t: 'code', rt: b.refresh, uid: tk.uid, cc: b.code_challenge, ru: b.redirect_uri, cid: b.client_id, exp: now() + CODE_TTL });
        const r = new URL(b.redirect_uri); r.searchParams.set('code', code); if (b.state) r.searchParams.set('state', b.state);
        return json({ redirect: r.toString() });
      }

      if (path === '/token' && req.method === 'POST') {
        const ct = req.headers.get('content-type') || '';
        const f = ct.includes('json') ? await req.json() : Object.fromEntries(new URLSearchParams(await req.text()));
        let sessData;
        if (f.grant_type === 'authorization_code') {
          const c = await open(env, f.code || '', 'code');
          if (!c) return oauthErr('invalid_grant', 'Código inválido ou expirado.');
          if (f.redirect_uri && f.redirect_uri !== c.ru) return oauthErr('invalid_grant', 'redirect_uri diferente.');
          if (!f.code_verifier || await sha256b64u(f.code_verifier) !== c.cc) return oauthErr('invalid_grant', 'PKCE inválido.');
          sessData = { rt: c.rt, uid: c.uid };
        } else if (f.grant_type === 'refresh_token') {
          const r = await open(env, f.refresh_token || '', 'rt');
          if (!r) return oauthErr('invalid_grant', 'Refresh token inválido ou expirado.');
          sessData = { rt: r.rt, uid: r.uid };
        } else return oauthErr('unsupported_grant_type', 'Use authorization_code ou refresh_token.');
        if (sessData.uid !== env.ALLOWED_UID) return oauthErr('invalid_grant', 'Conta não permitida.');
        return json({ access_token: await seal(env, { t: 'at', ...sessData, exp: now() + AT_TTL }), token_type: 'Bearer', expires_in: AT_TTL,
          refresh_token: await seal(env, { t: 'rt', ...sessData, exp: now() + RT_TTL }), scope: 'central' });
      }

      if (path === '/mcp') {
        const auth = req.headers.get('authorization') || '';
        const sess = auth.startsWith('Bearer ') ? await open(env, auth.slice(7), 'at') : null;
        if (!sess || sess.uid !== env.ALLOWED_UID)
          return json({ error: 'unauthorized' }, 401, { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` });
        if (req.method === 'GET') return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST', ...CORS } });
        if (req.method === 'DELETE') return new Response(null, { status: 204, headers: CORS });
        if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405, headers: CORS });
        return await handleMcp(req, env, sess);
      }
      if (path === '/') return html('<p style="font-family:sans-serif;padding:24px">Conector MCP da Central. Endereço para o Claude: <code>' + esc(origin) + '/mcp</code></p>');
      return new Response('Not found', { status: 404 });
    } catch (e) {
      return json({ error: 'server_error', message: (e && e.message) || String(e) }, 500);
    }
  },
};
