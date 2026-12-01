// ── DASHBOARD VIEW ────────────────────────────────────────────────────────────
import { Profiles, Candidates, Settings, Stages, AIConfig, Companies } from '../data/db.js';
import { el, esc, fmtDate, daysBetween, daysOpenLabel, scoreClass } from '../utils.js';
import { isAdmin, currentUser, Users } from '../auth/auth.js';
import { checkAIHealth } from '../data/screener.js';

// Selected efficiency date range (session-scoped): '30'|'90'|'180'|'365'|'all'|'custom'.
let dashRange = '90';
let dashCustomStart = '';   // 'YYYY-MM-DD'
let dashCustomEnd = '';     // 'YYYY-MM-DD'
// "By job posting" table state (session-scoped).
let dashPosFilter = 'open';                          // 'open' | 'archived' | 'all'
let dashPosSort = { key: 'candidates', dir: -1 };    // dir: 1 asc, -1 desc

// Staffing positions point at a client via companyId; internal ones store the name.
export function companyName(p) {
  if ((p.workspace || 'internal') === 'staffing') return Companies.name(p.companyId) || '—';
  return p.company || '—';
}
function ownerName(p) {
  if (!p.ownerId) return '—';
  const u = Users.all().find(x => x.id === p.ownerId);
  return u ? (u.name || u.username) : '—';
}

export function renderDashboard(navigate) {
  const ws = Settings.workspace();
  const profiles = Profiles.byWorkspace(ws);
  const wsProfileIds = new Set(profiles.map(p => p.id));
  const candidates = Candidates.all().filter(c => wsProfileIds.has(c.profileId));

  const wrap = el('div');

  // AI banner — rendered async once we know whether a key is set on the server.
  const banner = el('div', { class: 'banner banner-warn' });
  banner.style.display = 'flex';
  banner.style.alignItems = 'center';
  banner.style.flexWrap = 'wrap';
  banner.style.gap = '10px';
  banner.appendChild(el('span', {}, 'Checking AI status…'));
  wrap.appendChild(banner);
  renderAIBanner(banner, navigate);

  // KPIs
  const openCount = profiles.filter(p => (p.status || 'open') !== 'archived').length;
  const kpis = el('div', { class: 'grid grid-4' },
    kpi('Open Positions', openCount, 'actively screening'),
    kpi('Candidates Screened', candidates.length, 'all roles'),
    kpi('In Interviews', candidates.filter(c => { const s = Stages.get(c.stage); return s && s.kind === 'interview'; }).length, 'active in pipeline'),
    kpi('Avg Score', avgScore(candidates), 'across candidates'),
  );
  wrap.appendChild(kpis);

  // ── ROI metrics (proves the tool is working) ──────────────────────────────
  const hired = candidates.filter(c => { const s = Stages.get(c.stage); return s && s.kind === 'hired'; });
  // Hires that came from a Future Fit recycle (their history shows a prior future_fit stage).
  const hiredFromPool = hired.filter(c => (c.stageHistory || []).some(h => h.stage === 'future_fit')).length;
  const parked = candidates.filter(c => c.stage === 'future_fit').length;
  const interviewed = candidates.filter(c => (c.stageHistory || []).some(h => { const s = Stages.get(h.stage); return s && s.kind === 'interview'; })).length;
  const convRate = candidates.length ? Math.round(interviewed / candidates.length * 100) : 0;
  const roi = el('div', { class: 'grid grid-4' },
    kpi('Hired / Placed', hired.length, 'all roles'),
    kpi('Hires from Future Fit', hiredFromPool, 'recycle ROI', hiredFromPool > 0),
    kpi('In Future Fit', parked, 'recyclable pool'),
    kpi('Screen → Interview', convRate + '%', 'conversion rate'),
  );
  wrap.appendChild(roi);

  // ── Efficiency metrics with date range + prior-period comparison ──────────
  const effHeader = el('div', { style: 'display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;margin:26px 0 10px' });
  effHeader.appendChild(el('div', { class: 'section-label', style: 'font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--text2);font-weight:600;margin:0' }, 'Hiring efficiency'));
  const controls = el('div', { style: 'display:flex;gap:8px;align-items:center;flex-wrap:wrap' });
  const rangeSel = el('select', { style: 'max-width:200px' });
  [['30', 'Last 30 days'], ['90', 'Last 90 days'], ['180', 'Last 6 months'], ['365', 'Last 12 months'], ['all', 'All time'], ['custom', 'Custom range…']]
    .forEach(([v, l]) => { const o = el('option', { value: v }, l); if (v === dashRange) o.setAttribute('selected', 'selected'); rangeSel.appendChild(o); });
  rangeSel.addEventListener('change', () => { dashRange = rangeSel.value; navigate('dashboard'); });
  controls.appendChild(rangeSel);

  if (dashRange === 'custom') {
    const from = el('input', { type: 'date', value: dashCustomStart, style: 'max-width:150px' });
    const to = el('input', { type: 'date', value: dashCustomEnd, style: 'max-width:150px' });
    from.addEventListener('change', () => { dashCustomStart = from.value; navigate('dashboard'); });
    to.addEventListener('change', () => { dashCustomEnd = to.value; navigate('dashboard'); });
    controls.append(el('span', { class: 'muted', style: 'font-size:12px' }, 'from'), from, el('span', { class: 'muted', style: 'font-size:12px' }, 'to'), to);
  }
  effHeader.appendChild(controls);
  wrap.appendChild(effHeader);

  // Build current + prior windows for comparison.
  const now = Date.now();
  const dayMs = 86400000;
  let curStart, curEnd = null, priorStart = 0, priorEnd = 0, span = null, hasWindow = true;

  if (dashRange === 'all') {
    hasWindow = false; curStart = 0;
  } else if (dashRange === 'custom') {
    // Need both dates to apply a custom window; otherwise behave like "all".
    if (dashCustomStart && dashCustomEnd) {
      curStart = new Date(dashCustomStart).getTime();
      curEnd = new Date(dashCustomEnd).getTime() + dayMs - 1; // inclusive end day
      span = curEnd - curStart;
      priorEnd = curStart;
      priorStart = curStart - span;
    } else {
      hasWindow = false; curStart = 0;
    }
  } else {
    span = parseInt(dashRange, 10) * dayMs;
    curStart = now - span; curEnd = null;
    priorStart = now - 2 * span; priorEnd = curStart;
  }
  const comparing = hasWindow && span != null;

  const hiredAtIn = (c, start, end) => {
    const e = [...(c.stageHistory || [])].reverse().find(h => { const s = Stages.get(h.stage); return s && s.kind === 'hired'; });
    if (!e) return false; const t = new Date(e.at).getTime();
    return t >= start && (end == null || t <= end);
  };
  const screenedIn = (c, start, end) => { const t = new Date(c.createdAt).getTime(); return t >= start && (end == null || t <= end); };

  const curHired = hired.filter(c => hasWindow ? hiredAtIn(c, curStart, curEnd) : true);
  const priorHired = comparing ? hired.filter(c => hiredAtIn(c, priorStart, priorEnd)) : [];
  const curScreened = candidates.filter(c => hasWindow ? screenedIn(c, curStart, curEnd) : true);
  const priorScreened = comparing ? candidates.filter(c => screenedIn(c, priorStart, priorEnd)) : [];
  const curInterviewed = curScreened.filter(c => (c.stageHistory || []).some(h => { const s = Stages.get(h.stage); return s && s.kind === 'interview'; })).length;

  const m = {
    tth: avgDaysToHire(curHired),
    perHire: curHired.length ? Math.round(curInterviewed / curHired.length * 10) / 10 : null,
    fill: avgDaysToFill(profiles, hasWindow ? curStart : null, curEnd),
    accept: offerAcceptRate(curScreened),
  };
  const pm = comparing ? {
    tth: avgDaysToHire(priorHired),
    perHire: priorHired.length ? Math.round(priorScreened.filter(c => (c.stageHistory || []).some(h => { const s = Stages.get(h.stage); return s && s.kind === 'interview'; })).length / priorHired.length * 10) / 10 : null,
    fill: avgDaysToFill(profiles, priorStart, priorEnd),
    accept: offerAcceptRate(priorScreened),
  } : {};

  const eff = el('div', { class: 'grid grid-4' },
    kpiTrend('Avg Time to Hire', m.tth, pm.tth, 'd', 'lower is better', true),
    kpiTrend('Interviewed / Hire', m.perHire, pm.perHire, '', 'candidates per hire', true),
    kpiTrend('Avg Time to Fill', m.fill, pm.fill, 'd', 'opened → filled', true),
    kpiTrend('Offer Accept Rate', m.accept, pm.accept, '%', 'offers → hires', false),
  );
  wrap.appendChild(eff);

  // ── By job posting ────────────────────────────────────────────────────────
  const rangeLabel = !hasWindow ? 'All time'
    : dashRange === 'custom' ? `${dashCustomStart} – ${dashCustomEnd}`
    : rangeSel.options[rangeSel.selectedIndex].text;
  wrap.appendChild(renderByPosting(profiles, hasWindow ? { start: curStart, end: curEnd } : {}, rangeLabel, navigate));

  // ── Pipeline funnel (company-wide) ────────────────────────────────────────
  const funnelCard = el('div', { class: 'card' });
  funnelCard.appendChild(el('div', { class: 'card-header' }, el('h2', {}, 'Pipeline funnel')));
  const screenedN = candidates.length;
  const interviewN = interviewed;
  const offerN = candidates.filter(c => (c.stageHistory || []).some(h => { const s = Stages.get(h.stage); return s && s.kind === 'offer'; })).length;
  const hiredN = hired.length;
  const funnel = [
    ['Screened', screenedN, 'pf-blue'],
    ['Interviewed', interviewN, 'pf-orange'],
    ['Offered', offerN, 'pf-yellow'],
    ['Hired', hiredN, 'pf-green'],
  ];
  const maxF = Math.max(1, ...funnel.map(f => f[1]));
  funnel.forEach(([label, n, cls], i) => {
    const prev = i > 0 ? funnel[i - 1][1] : null;
    const dropPct = prev && prev > 0 ? Math.round(n / prev * 100) : null;
    const rowEl = el('div', { style: 'display:flex;align-items:center;gap:14px;padding:9px 0;border-bottom:1px solid var(--border)' });
    rowEl.innerHTML = `
      <div style="width:120px;font-weight:600;font-size:13px">${label}</div>
      <div class="pf-track" style="flex:1"><div class="pf-fill ${cls}" style="width:${Math.round(n / maxF * 100)}%"></div></div>
      <div style="width:120px;text-align:right;font-size:13px"><strong>${n}</strong>${dropPct != null ? ` <span class="muted">(${dropPct}% of prev)</span>` : ''}</div>`;
    funnelCard.appendChild(rowEl);
  });
  wrap.appendChild(funnelCard);

  // ── Positions needing attention ───────────────────────────────────────────
  const openProfiles = profiles.filter(p => (p.status || 'open') !== 'archived');
  const attention = openProfiles.map(p => {
    const inRunning = Candidates.byProfile(p.id).filter(c => { const s = Stages.get(c.stage); return c.result && s && s.kind !== 'reject' && s.kind !== 'hired' && s.kind !== 'parked'; }).length;
    return { p, inRunning, days: daysOpen(p.openedAt || p.createdAt) };
  }).filter(x => x.inRunning === 0 || x.days >= 21)
    .sort((a, b) => b.days - a.days)
    .slice(0, 6);
  if (attention.length) {
    const attn = el('div', { class: 'card' });
    attn.appendChild(el('div', { class: 'card-header' }, el('h2', {}, '⚠️ Positions needing attention')));
    const table = el('table');
    table.innerHTML = `<thead><tr><th>Position</th><th>Company</th><th>In the running</th><th>Days open</th></tr></thead>`;
    const tb = el('tbody');
    attention.forEach(({ p, inRunning, days }) => {
      const co = companyName(p);
      const tr = el('tr', { style: 'cursor:pointer', onclick: () => navigate('results', p.id) });
      tr.innerHTML = `
        <td><strong>${esc(p.role)}</strong></td>
        <td>${esc(co)}</td>
        <td>${inRunning === 0 ? '<span class="badge badge-red">0 active</span>' : inRunning}</td>
        <td>${days}d</td>`;
      tb.appendChild(tr);
    });
    table.appendChild(tb);
    attn.appendChild(table);
    wrap.appendChild(attn);
  }

  return wrap;
}

// ── By job posting ────────────────────────────────────────────────────────────
// Per-position metrics (no DOM). `win` = { start, end } in ms epoch, filtering
// candidates by when they were screened (createdAt) exactly like the Hiring
// efficiency section; omit for all time. Only scored candidates (c.result) count.
// Screen → interview uses the same rule as the company-wide KPI: the candidate's
// stageHistory has an 'interview'-kind stage.
export function positionMetrics(profiles, win = {}) {
  const start = win.start != null ? win.start : null;
  const end = win.end != null ? win.end : null;
  const kinds = {};
  Stages.all().forEach(s => { kinds[s.id] = s.kind; });
  const byProfile = {};
  Candidates.all().forEach(c => { (byProfile[c.profileId] || (byProfile[c.profileId] = [])).push(c); });
  const inWin = c => {
    if (start == null) return true;
    const t = new Date(c.createdAt).getTime();
    return t >= start && (end == null || t <= end);
  };
  return profiles.map(p => {
    const all = byProfile[p.id] || [];
    const cands = all.filter(c => c.result && inWin(c));
    const kindIs = k => cands.filter(c => kinds[c.stage] === k).length;
    const scores = cands.map(c => c.result.score || 0);
    const threshold = p.threshold != null && p.threshold !== '' ? Number(p.threshold) : 60;
    const interviewed = cands.filter(c => (c.stageHistory || []).some(h => kinds[h.stage] === 'interview')).length;
    let last = null;
    all.forEach(c => {
      [c.createdAt, ...(c.stageHistory || []).map(h => h.at)].forEach(at => {
        const t = new Date(at).getTime();
        if (!isNaN(t) && (last == null || t > last)) last = t;
      });
    });
    const archived = p.status === 'archived';
    const opened = p.openedAt || p.createdAt;
    return {
      p,
      id: p.id,
      role: p.role || '',
      company: companyName(p),
      owner: ownerName(p),
      archived,
      urgent: p.priority === 'urgent',
      opened,
      archivedAt: p.archivedAt || null,
      daysOpen: daysBetween(opened, archived && p.archivedAt ? new Date(p.archivedAt) : new Date()),
      candidates: cands.length,
      running: cands.filter(c => { const k = kinds[c.stage]; return k !== 'reject' && k !== 'parked' && k !== 'hired'; }).length,
      interview: kindIs('interview'),
      offer: kindIs('offer'),
      hired: kindIs('hired'),
      rejected: kindIs('reject'),
      futureFit: cands.filter(c => c.stage === 'future_fit').length,
      scoreSum: scores.reduce((a, b) => a + b, 0),
      avg: scores.length ? Math.round(scores.reduce((a, b) => a + b, 0) / scores.length) : null,
      above: scores.filter(s => s >= threshold).length,
      interviewed,
      conv: cands.length ? Math.round(interviewed / cands.length * 100) : null,
      last,
    };
  });
}
// Totals across rows (averages/rates weighted by candidate count).
export function positionTotals(rows) {
  const sum = k => rows.reduce((a, r) => a + r[k], 0);
  const n = sum('candidates');
  return {
    positions: rows.length,
    candidates: n, running: sum('running'), interview: sum('interview'), offer: sum('offer'),
    hired: sum('hired'), rejected: sum('rejected'), futureFit: sum('futureFit'), above: sum('above'),
    interviewed: sum('interviewed'),
    avg: n ? Math.round(sum('scoreSum') / n) : null,
    conv: n ? Math.round(sum('interviewed') / n * 100) : null,
    last: rows.reduce((m, r) => (r.last != null && (m == null || r.last > m) ? r.last : m), null),
  };
}
function lastActivityLabel(t) {
  if (t == null) return '—';
  const d = daysBetween(new Date(t).toISOString());
  if (d <= 0) return 'today';
  if (d === 1) return '1 day ago';
  if (d <= 30) return `${d} days ago`;
  return fmtDate(new Date(t).toISOString());
}

// Numeric columns: [key, short header, full meaning (tooltip)]. Position,
// company and owner share the first column (see renderByPosting).
const POS_COLS = [
  ['daysOpen', 'Days open', 'Days open (or archive date)'],
  ['candidates', 'Cands', 'Candidates screened'],
  ['running', 'Running', 'In the running'],
  ['interview', 'Interviews', 'Currently in interviews'],
  ['offer', 'Offers', 'Currently at offer'],
  ['hired', 'Hired', 'Hired'],
  ['rejected', 'Rejected', 'Rejected'],
  ['futureFit', 'Future Fit', 'Parked as Future Fit'],
  ['avg', 'Avg', 'Average AI score'],
  ['above', '≥\u00a0Thr.', 'Scored at or above the position threshold'],
  ['conv', 'Scr→Int', 'Screen → interview conversion (% of screened who reached an interview)'],
  ['last', 'Last activity', 'Last activity (newest screen or stage change)'],
];

function renderByPosting(profiles, win, rangeLabel, navigate) {
  const card = el('div', { class: 'card' });
  const allRows = positionMetrics(profiles, win);

  const header = el('div', { class: 'card-header', style: 'flex-wrap:wrap;gap:10px' });
  const titleBox = el('div');
  titleBox.appendChild(el('h2', {}, 'By job posting'));
  titleBox.appendChild(el('div', { class: 'muted', style: 'font-size:12px;margin-top:4px' },
    `Candidates screened in the Hiring efficiency range (${rangeLabel}). Click a row to open the position.`));
  const toggles = el('div', { style: 'display:flex;gap:6px' });
  header.append(titleBox, toggles);
  card.appendChild(header);

  const body = el('div', { class: 'pos-scroll' });
  card.appendChild(body);

  const draw = () => {
    toggles.innerHTML = '';
    [['open', 'Open'], ['archived', 'Archived'], ['all', 'All']].forEach(([v, l]) => {
      toggles.appendChild(el('button', {
        class: `btn btn-sm${dashPosFilter === v ? ' btn-primary' : ''}`,
        onclick: () => { dashPosFilter = v; draw(); },
      }, l));
    });

    const rows = allRows.filter(r => dashPosFilter === 'all' || (dashPosFilter === 'archived' ? r.archived : !r.archived));
    body.innerHTML = '';
    if (!rows.length) {
      const label = dashPosFilter === 'all' ? '' : `${dashPosFilter} `;
      body.appendChild(el('div', { class: 'muted', style: 'padding:16px 0;text-align:center' }, `No ${label}positions in this workspace.`));
      return;
    }
    const { key, dir } = dashPosSort;
    const val = r => {
      const v = r[key];
      if (typeof v === 'string') return v.toLowerCase();
      return v == null ? -Infinity : v;
    };
    rows.sort((a, b) => {
      const x = val(a), y = val(b);
      const c = x < y ? -1 : x > y ? 1 : 0;
      return (c * dir) || (b.candidates - a.candidates) || a.role.localeCompare(b.role);
    });

    const table = el('table', { class: 'pos-table' });
    const thead = el('thead');
    const htr = el('tr');
    const sortBy = (k, numeric) => {
      dashPosSort = k === key ? { key: k, dir: -dir } : { key: k, dir: numeric ? -1 : 1 };
      draw();
    };
    const arrowFor = k => k === key ? (dir === 1 ? '\u00a0▲' : '\u00a0▼') : '';
    // First column: sort by position, company or owner.
    const posTh = el('th', { class: 'pos-col' });
    [['role', 'Position'], ['company', 'Company'], ['owner', 'Owner']].forEach(([k, label], i) => {
      if (i) posTh.appendChild(document.createTextNode(' · '));
      posTh.appendChild(el('span', { class: 'pos-sort', title: 'Sort by ' + label.toLowerCase(), onclick: () => sortBy(k, false) }, label + arrowFor(k)));
    });
    htr.appendChild(posTh);
    POS_COLS.forEach(([k, label, full]) => {
      htr.appendChild(el('th', {
        class: 'pos-num pos-sort',
        title: `${full} — click to sort`,
        onclick: () => sortBy(k, true),
      }, label + arrowFor(k)));
    });
    thead.appendChild(htr);
    table.appendChild(thead);

    const num = n => `<td class="pos-num mono">${n}</td>`;
    const chip = v => v == null ? '<span class="muted">—</span>' : `<span class="score-chip ${scoreClass(v)}">${v}</span>`;
    const tb = el('tbody');
    rows.forEach(r => {
      const tr = el('tr', { style: 'cursor:pointer', onclick: () => navigate('results', r.id) });
      const badges = (r.urgent ? ' <span class="badge badge-red">Urgent</span>' : '')
        + (r.archived ? ' <span class="badge badge-gray">Archived</span>' : '');
      const timing = r.archived ? `<span class="muted">archived ${esc(fmtDate(r.archivedAt))}</span>` : esc(daysOpenLabel(r.opened));
      tr.innerHTML = `
        <td class="pos-col"><strong>${esc(r.role)}</strong>${badges}
          <div class="pos-sub muted">${esc(r.company)} · ${esc(r.owner)}</div></td>
        <td class="pos-num mono">${timing}</td>
        ${num(r.candidates)}${num(r.running)}${num(r.interview)}${num(r.offer)}${num(r.hired)}${num(r.rejected)}${num(r.futureFit)}
        <td class="pos-num">${chip(r.avg)}</td>
        ${num(r.above)}
        ${num(r.conv == null ? '—' : r.conv + '%')}
        <td class="pos-num muted">${esc(lastActivityLabel(r.last))}</td>`;
      tb.appendChild(tr);
    });
    const t = positionTotals(rows);
    const tot = el('tr', { class: 'pos-total' });
    tot.innerHTML = `
      <td class="pos-col">Total (${t.positions} position${t.positions === 1 ? '' : 's'})</td><td></td>
      ${num(t.candidates)}${num(t.running)}${num(t.interview)}${num(t.offer)}${num(t.hired)}${num(t.rejected)}${num(t.futureFit)}
      <td class="pos-num">${chip(t.avg)}</td>
      ${num(t.above)}
      ${num(t.conv == null ? '—' : t.conv + '%')}
      <td class="pos-num muted">${esc(lastActivityLabel(t.last))}</td>`;
    tb.appendChild(tot);
    table.appendChild(tb);
    body.appendChild(table);
  };
  draw();
  return card;
}

// Renders the AI banner from the server's readiness status. The key lives in
// the server environment (.env in dev, host secrets in prod) — the browser only
// learns whether AI is READY, never the key itself.
async function renderAIBanner(banner, navigate) {
  const model = 'claude-sonnet-4-5';
  // AI runs through the Supabase 'screen' Edge Function, so it's available
  // whenever Supabase is configured.
  const { isConfigured } = await import('../auth/supabaseClient.js');
  const aiReady = isConfigured();

  banner.innerHTML = '';

  if (!aiReady) {
    banner.className = 'banner banner-warn';
    const msg = el('span');
    msg.innerHTML = `🧪 Running the <strong>rule-based baseline</strong>. Connect Supabase (config.js) and deploy the <code>screen</code> function to enable Claude screening.`;
    banner.append(msg);
    return;
  }

  // AI is available. The on/off setting is SHARED across the team and only an
  // admin can change it; everyone else just sees which engine is in use.
  const ai = await AIConfig.refresh();
  const admin = isAdmin();

  // Check whether AI actually works when it's ON (everyone), or when it's OFF
  // for admins only (so they know before turning it on).
  let health = null;
  if (ai.enabled || admin) {
    banner.innerHTML = '';
    banner.append(el('span', {}, 'Checking AI status…'));
    health = await checkAIHealth();
    if (!banner.isConnected) return;
  }
  const broken = ai.enabled && health && !health.ok;

  banner.innerHTML = '';
  banner.className = `banner ${broken ? 'banner-error' : (ai.enabled ? 'banner-info' : 'banner-warn')}`;
  const msg = el('span');
  const scope = ' for <strong>everyone</strong>';
  if (broken) {
    msg.innerHTML = `⚠️ AI screening is <strong>ON</strong> but <strong>NOT working</strong> — resumes are being scored with the rules engine. Reason: ${esc(health.reason)}`;
  } else {
    msg.innerHTML = ai.enabled
      ? `🤖 AI screening is <strong>ON</strong>${scope} (Claude ${esc(ai.model || model)}). Falls back to rules on any error.`
      : `📏 AI screening is <strong>OFF</strong>${scope} — resumes are scored with the rules engine.`;
  }
  if (!ai.enabled && admin && health && !health.ok) {
    msg.innerHTML += ` <span class="muted">AI is not available yet: ${esc(health.reason)}</span>`;
  }
  if (!admin) {
    msg.innerHTML += ' <span class="muted">Set by an admin.</span>';
    banner.append(msg);
    return;
  }
  const recheck = el('button', {
    class: 'btn btn-sm btn-ghost',
    onclick: async () => {
      banner.innerHTML = '';
      banner.append(el('span', {}, 'Checking AI status…'));
      await checkAIHealth({ force: true });
      renderAIBanner(banner, navigate);
    },
  }, 'Re-check');
  const toggle = el('button', {
    class: `btn btn-sm ${ai.enabled ? '' : 'btn-primary'}`,
    style: 'margin-left:auto',
    onclick: () => {
      const cur = AIConfig.get();
      const u = currentUser();
      AIConfig.set({ enabled: !cur.enabled, model: cur.model || model }, u ? u.name : '');
      navigate('dashboard');
    },
  }, ai.enabled ? 'Turn AI off for everyone' : 'Turn AI on for everyone');
  banner.append(msg, toggle, recheck);
}

function kpi(label, value, sub, highlight) {
  const d = el('div', { class: `kpi${highlight ? ' kpi-highlight' : ''}` });
  d.innerHTML = `<div class="label">${label}</div><div class="value">${value}</div><div class="sub">${sub}</div>`;
  return d;
}
function avgScore(cands) {
  const scored = cands.filter(c => c.result);
  if (!scored.length) return '—';
  return Math.round(scored.reduce((s, c) => s + (c.result.score || 0), 0) / scored.length);
}

// ── Metric helpers ────────────────────────────────────────────────────────
function daysOpen(dateStr) {
  if (!dateStr) return 0;
  const then = new Date(dateStr); if (isNaN(then)) return 0;
  return Math.max(0, Math.floor((Date.now() - then) / 86400000));
}
function daysBetweenIso(a, b) {
  const d1 = new Date(a), d2 = new Date(b);
  if (isNaN(d1) || isNaN(d2)) return null;
  return Math.max(0, Math.round((d2 - d1) / 86400000));
}
// Avg days from first stage entry (screened) to the hired entry.
function avgDaysToHire(hired) {
  const spans = [];
  hired.forEach(c => {
    const hist = c.stageHistory || [];
    if (!hist.length) return;
    const start = hist[0].at;
    const hireEntry = [...hist].reverse().find(h => { const s = Stages.get(h.stage); return s && s.kind === 'hired'; });
    if (start && hireEntry) { const d = daysBetweenIso(start, hireEntry.at); if (d != null) spans.push(d); }
  });
  if (!spans.length) return null;
  return Math.round(spans.reduce((a, b) => a + b, 0) / spans.length);
}
// Avg days a filled position was open (openedAt → first hire). Optional window
// filters by when the hire happened: [winStart, winEnd) in ms epoch.
function avgDaysToFill(profiles, winStart, winEnd) {
  const spans = [];
  profiles.forEach(p => {
    const hires = Candidates.byProfile(p.id).filter(c => { const s = Stages.get(c.stage); return s && s.kind === 'hired'; });
    if (!hires.length) return;
    const hireEntry = hires.map(c => [...(c.stageHistory || [])].reverse().find(h => { const s = Stages.get(h.stage); return s && s.kind === 'hired'; })).filter(Boolean).sort((a, b) => String(a.at).localeCompare(String(b.at)))[0];
    const opened = p.openedAt || p.createdAt;
    if (!opened || !hireEntry) return;
    if (winStart != null) { const t = new Date(hireEntry.at).getTime(); if (t < winStart || (winEnd != null && t >= winEnd)) return; }
    const d = daysBetweenIso(opened, hireEntry.at); if (d != null) spans.push(d);
  });
  if (!spans.length) return null;
  return Math.round(spans.reduce((a, b) => a + b, 0) / spans.length);
}

// A KPI card that shows the value plus the change vs the prior period.
// lowerIsBetter flips the color of the delta (e.g. time-to-hire going down = good).
function kpiTrend(label, val, prior, unit, sub, lowerIsBetter) {
  const d = el('div', { class: 'kpi' });
  const show = v => v == null ? '—' : `${v}${unit}`;
  let delta = '';
  if (val != null && prior != null && prior !== 0) {
    const diff = val - prior;
    if (diff !== 0) {
      const good = lowerIsBetter ? diff < 0 : diff > 0;
      const arrow = diff > 0 ? '▲' : '▼';
      delta = `<span class="kpi-delta ${good ? 'kd-good' : 'kd-bad'}">${arrow} ${Math.abs(diff).toFixed(unit === '' ? 1 : 0)}${unit} vs prior</span>`;
    } else {
      delta = `<span class="kpi-delta">no change</span>`;
    }
  } else if (val != null && prior != null && prior === 0) {
    delta = `<span class="kpi-delta">new</span>`;
  }
  d.innerHTML = `<div class="label">${label}</div><div class="value">${show(val)}</div><div class="sub">${sub}${delta ? ' · ' + delta : ''}</div>`;
  return d;
}
// % of candidates who reached an offer stage that ended up hired.
function offerAcceptRate(cands) {
  const reachedOffer = cands.filter(c => (c.stageHistory || []).some(h => { const s = Stages.get(h.stage); return s && s.kind === 'offer'; }));
  if (!reachedOffer.length) return null;
  const hiredOfThose = reachedOffer.filter(c => { const s = Stages.get(c.stage); return s && s.kind === 'hired'; }).length;
  return Math.round(hiredOfThose / reachedOffer.length * 100);
}
