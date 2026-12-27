'use strict';
const KEY = 'workout-app';
const $app = document.getElementById('app');
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const num = (v, min, max, dflt) => {
  const n = parseFloat(String(v ?? '').replace(',', '.'));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : dflt;
};
const int = (v, min, max, dflt) => Math.round(num(v, min, max, dflt));
const DAY = 864e5;

/* ---------- data ---------- */
const newExercise = () => ({ id: uid(), name: '', type: 'reps', sets: 3, reps: 8, secs: 45, weight: 0, rest: 90 });
const cleanExercise = e => ({
  id: uid(), name: String(e.name || '').trim().slice(0, 80) || 'Exercise', type: e.type === 'time' ? 'time' : 'reps',
  sets: int(e.sets, 1, 30, 3), reps: int(e.reps, 1, 999, 8), secs: int(e.secs, 1, 36000, 45),
  weight: num(e.weight, 0, 9999, 0), rest: int(e.rest, 0, 3600, 90)
});
// Rebuilds everything field by field, so a damaged or foreign backup cannot break the app.
function cleanData(d) {
  if (!d || !Array.isArray(d.routines) || !Array.isArray(d.history)) throw new Error('Not a workout backup');
  return {
    routines: d.routines.map(r => ({
      id: String(r.id || uid()).replace(/[^\w-]/g, ''), name: String(r.name || 'Routine').slice(0, 80),
      exercises: (r.exercises || []).map(cleanExercise)
    })),
    history: d.history.map(h => ({
      id: String(h.id || uid()).replace(/[^\w-]/g, ''), routineId: String(h.routineId || ''), name: String(h.name || 'Workout').slice(0, 80),
      startedAt: num(h.startedAt, 0, 8e15, 0), duration: int(h.duration, 0, 1e7, 0), setup: int(h.setup, 0, 1e7, 0),
      exercises: (h.exercises || []).map(e => ({
        ...cleanExercise(e),
        done: (e.done || []).map(s => ({ w: num(s.w, 0, 9999, 0), r: int(s.r, 0, 999, 0), s: int(s.s, 0, 36000, 0) }))
      }))
    })).sort((a, b) => a.startedAt - b.startedAt),
    settings: { sound: d.settings?.sound !== false, unit: d.settings?.unit === 'lb' ? 'lb' : 'kg' }
  };
}
let db = { routines: [], history: [], settings: { sound: true, unit: 'kg' }, active: null, lastBackup: 0 };
try { const s = localStorage.getItem(KEY); if (s) db = { ...db, ...JSON.parse(s) }; }
catch (e) { alert('Your saved data could not be read. Import a backup from Settings.'); }
function save() {
  try { localStorage.setItem(KEY, JSON.stringify(db)); }
  catch (e) { alert('Could not save. Your phone may be low on storage.'); }
}

/* ---------- formatting ---------- */
const mmss = s => {
  s = Math.max(0, Math.floor(s));
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, x = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${x}` : `${m}:${x}`;
};
const ago = t => {
  const a = new Date(t), b = new Date(); a.setHours(0, 0, 0, 0); b.setHours(0, 0, 0, 0);
  const d = Math.round((b - a) / DAY);
  return d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`;
};
const date = t => new Date(t).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const setText = (e, s) => e.type === 'time' ? mmss(s.s) : (s.w ? `${s.w} ${db.settings.unit} × ${s.r}` : plural(s.r, 'rep'));
const planText = e => `${e.sets} × ${e.type === 'time' ? mmss(e.secs) : e.reps}`;

/* ---------- sound and screen ---------- */
let audio;
function unlockAudio() {
  try {
    if (!audio) {
      // "ambient" mixes with music instead of stopping it.
      if (navigator.audioSession) navigator.audioSession.type = 'ambient';
      audio = new (window.AudioContext || window.webkitAudioContext)();
    }
    if (audio.state !== 'running') audio.resume().catch(() => {});
  } catch (e) { /* no audio available */ }
}
function beep() {
  if (!db.settings.sound || !audio) return;
  [0, .22, .44].forEach((t, i) => {
    const o = audio.createOscillator(), g = audio.createGain(), at = audio.currentTime + t, len = i === 2 ? .45 : .14;
    o.frequency.value = i === 2 ? 1320 : 880;
    g.gain.setValueAtTime(.0001, at);
    g.gain.exponentialRampToValueAtTime(.8, at + .015);
    g.gain.exponentialRampToValueAtTime(.0001, at + len);
    o.connect(g).connect(audio.destination); o.start(at); o.stop(at + len + .02);
  });
}
let lock = null, locking = false;
async function syncWakeLock() {
  if (!db.active) { lock?.release().catch(() => {}); lock = null; return; }
  if (document.hidden || locking || (lock && !lock.released) || !navigator.wakeLock) return;
  locking = true;
  try { lock = await navigator.wakeLock.request('screen'); } catch (e) { /* retried on next touch */ }
  locking = false;
  if (!db.active) syncWakeLock();
}
let flashUntil = 0;
function flash(on) { flashUntil = on ? Date.now() + 10000 : 0; document.body.classList.toggle('go', on); }

/* ---------- workout engine: all times are clock timestamps, so locking the phone cannot skew them ---------- */
const pending = e => !e.skipped && e.done.length < e.sets;
const current = () => db.active.queue.find(pending);
const elapsed = a => ((a.pausedAt || a.doneAt || Date.now()) - a.startedAt - a.pausedTotal) / 1000;
const left = a => (a.endAt - (a.pausedAt || Date.now())) / 1000;

function lastFor(ex) {
  const n = ex.name.toLowerCase();
  for (let i = db.history.length - 1; i >= 0; i--) {
    const m = db.history[i].exercises.find(e => e.type === ex.type && e.done.length && e.name.toLowerCase() === n);
    if (m) return m;
  }
  return null;
}
function draftFor(ex) {
  const last = lastFor(ex), i = ex.done.length, l = last && (last.done[i] || last.done[last.done.length - 1]);
  let w = l ? l.w : ex.weight;
  const prev = ex.done[i - 1];
  // If you changed the weight earlier in this workout, carry that change on.
  if (prev) {
    const p = last ? (last.done[i - 1] || last.done[last.done.length - 1]).w : ex.weight;
    if (prev.w !== p) w = prev.w;
  }
  return { w, r: l && l.r ? l.r : ex.reps };
}
function heavierTip(ex) {
  if (ex.type !== 'reps') return '';
  const l = lastFor(ex);
  if (!l || l.done.length < ex.sets || !l.done.every(s => s.r >= ex.reps)) return '';
  const top = Math.max(...l.done.map(s => s.w));
  return top > 0 ? `You reached ${ex.reps} reps in every set last time. Try more than ${top} ${db.settings.unit}.` : '';
}
function toSet() {
  const a = db.active, ex = current();
  a.endAt = 0; a.switchAt = 0;
  if (!ex) { a.phase = 'done'; a.doneAt = Date.now(); return; }
  a.phase = 'set'; a.draft = draftFor(ex);
}
function startWorkout(r) {
  db.active = {
    routineId: r.id, name: r.name, startedAt: Date.now(), pausedTotal: 0, pausedAt: 0, doneAt: 0, setup: 0,
    queue: r.exercises.map(e => ({ ...e, done: [], skipped: false })), log: [], phase: 'set', endAt: 0, switchAt: 0, draft: null
  };
  toSet();
}
function logSet(entry, at = Date.now()) {
  const a = db.active, ex = current();
  ex.done.push(entry); a.log.push(ex.id);
  if (!current() || !ex.rest) return toSet();
  a.phase = 'rest'; a.endAt = at + ex.rest * 1000;
}
function endSwitch() {
  const a = db.active;
  if (a.phase === 'switch') a.setup += (Date.now() - a.switchAt) / 1000;
}
function resume() {
  const a = db.active, d = Date.now() - a.pausedAt;
  a.pausedTotal += d; a.pausedAt = 0;
  if (a.endAt) a.endAt += d;
  if (a.switchAt) a.switchAt += d;
}
function undo() {
  const a = db.active, id = a.log.pop(), i = a.queue.findIndex(e => e.id === id);
  if (i < 0) return;
  endSwitch();
  if (a.doneAt) { a.pausedTotal += Date.now() - a.doneAt; a.doneAt = 0; }
  const [ex] = a.queue.splice(i, 1); a.queue.unshift(ex); ex.skipped = false;
  const s = ex.done.pop();
  toSet(); a.draft = { w: s.w, r: s.r || ex.reps };
}
// Called after the upcoming exercise changes: a running rest continues, otherwise show the new set.
function queueChanged() { if (db.active.phase !== 'rest' && db.active.phase !== 'switch' || !current()) { endSwitch(); toSet(); } }
function finish() {
  const a = db.active;
  endSwitch();
  const exercises = a.queue.filter(e => e.done.length).map(({ skipped, ...e }) => e);
  if (exercises.length) {
    db.history.push({ id: uid(), routineId: a.routineId, name: a.name, startedAt: a.startedAt, duration: Math.round(elapsed(a)), setup: Math.round(a.setup), exercises });
  }
  db.active = null; flash(false);
  view = exercises.length ? { name: 'detail', id: db.history[db.history.length - 1].id, fresh: true } : { name: 'home' };
}
function tick() {
  if (document.hidden) return;
  if (flashUntil && Date.now() > flashUntil) flash(false);
  const a = db.active;
  if (!a || view.name !== 'workout') return;
  let changed = false;
  while (!a.pausedAt && a.endAt && Date.now() >= a.endAt) {
    changed = true;
    if (a.phase === 'timed') logSet({ w: 0, r: 0, s: current().secs }, a.endAt);
    else { toSet(); flash(true); }
  }
  if (changed) { beep(); save(); render(); return; }
  const c = document.getElementById('clock'), t = document.getElementById('timer');
  if (c) c.textContent = mmss(elapsed(a));
  if (t) t.textContent = a.phase === 'switch' ? mmss(((a.pausedAt || Date.now()) - a.switchAt) / 1000) : mmss(Math.ceil(left(a)));
}

/* ---------- screens ---------- */
let view = { name: db.active ? 'workout' : 'home' };
let edit = null;
const b = (act, text, cls = '', extra = '') => `<button class="${cls}" data-act="${act}" ${extra}>${text}</button>`;
const nav = on => `<nav>${[['home', 'Routines'], ['history', 'History'], ['settings', 'Settings']].map(([k, t]) => b('go', t, '', `data-v="${k}" ${k === on ? 'aria-current="page"' : ''}`)).join('')}</nav>`;
const backupDue = () => {
  const n = db.history.filter(h => h.startedAt > db.lastBackup).length;
  return n >= 5 && Date.now() - db.lastBackup > 14 * DAY;
};

const screens = {
  home() {
    return `<h1>Routines</h1>
    ${db.active ? `<div class="card"><h2>${esc(db.active.name)} in progress</h2>${b('go', 'Return to workout', 'primary', 'data-v="workout"')}</div>` : ''}
    ${backupDue() ? `<div class="card"><p>Your history is only on this phone. Save a backup now.</p>${b('export', 'Export backup')}</div>` : ''}
    ${db.routines.map(r => {
      const l = db.history.filter(h => h.routineId === r.id).pop();
      return `<div class="card"><div class="row between"><h2>${esc(r.name)}</h2>${b('edit', 'Edit', 'plain', `data-id="${esc(r.id)}" aria-label="Edit ${esc(r.name)}"`)}</div>
      <p class="dim small">${r.exercises.map(e => esc(e.name)).join(', ')}</p>
      <p class="dim small">${l ? `Last done ${ago(l.startedAt)}` : 'Not done yet'}</p>
      ${db.active ? '' : b('start', 'Start', 'primary', `data-id="${esc(r.id)}" aria-label="Start ${esc(r.name)}"`)}</div>`;
    }).join('') || '<p class="dim">Create your first routine, such as Push day or Legs. New exercises start at 3 sets of 8 reps with 90 seconds rest.</p>'}
    ${b('new', 'New routine', db.routines.length ? '' : 'primary')}${nav('home')}`;
  },
  edit() {
    const f = (i, k, label, v, mode = 'numeric') => `<label>${label}<input data-i="${i}" data-k="${k}" inputmode="${mode}" value="${esc(v)}"></label>`;
    return `<div class="row between">${b('cancel', 'Cancel', 'plain')}${b('saveRoutine', 'Save', 'primary')}</div>
    <label>Routine name<input data-k="name" maxlength="80" placeholder="Push day" value="${esc(edit.name)}"></label>
    ${edit.exercises.map((e, i) => `<div class="card">
      <label>Exercise ${i + 1}<input data-i="${i}" data-k="name" maxlength="80" placeholder="Bench press" value="${esc(e.name)}"></label>
      <div class="seg">${b('type', 'Sets and reps', '', `data-i="${i}" data-v="reps" aria-pressed="${e.type === 'reps'}"`)}${b('type', 'Timed', '', `data-i="${i}" data-v="time" aria-pressed="${e.type === 'time'}"`)}</div>
      <div class="grid">${f(i, 'sets', 'Sets', e.sets)}${e.type === 'reps' ? f(i, 'reps', 'Reps', e.reps) : f(i, 'secs', 'Seconds per set', e.secs)}
      ${f(i, 'rest', 'Rest (seconds)', e.rest)}${e.type === 'reps' ? f(i, 'weight', `Starting weight (${db.settings.unit})`, e.weight || '', 'decimal') : ''}</div>
      <div class="row between"><span>${i ? b('up', 'Move up', 'plain', `data-i="${i}"`) : ''}${i < edit.exercises.length - 1 ? b('down', 'Move down', 'plain', `data-i="${i}"`) : ''}</span>${b('remove', 'Remove', 'plain danger', `data-i="${i}"`)}</div>
    </div>`).join('')}
    ${b('add', 'Add exercise')}${edit.id ? b('deleteRoutine', 'Delete routine', 'plain danger') : ''}`;
  },
  workout() {
    const a = db.active, ex = current();
    const top = `<div class="row between"><span class="dim small">${esc(a.name)}</span><span id="clock" class="num" aria-label="Workout time">${mmss(elapsed(a))}</span></div>`;
    if (a.pausedAt) return `${top}<div class="center"><div class="title">Paused</div><p class="dim">All timers are stopped.</p></div>${b('resume', 'Resume', 'primary big')}${b('end', 'End workout', 'plain danger')}`;
    if (a.phase === 'done') return `${top}<div class="center"><div class="title">All done</div><p class="dim">${plural(a.log.length, 'set')} completed</p></div>${b('finish', 'Save workout', 'primary big')}${a.log.length ? b('undo', 'Undo last set', 'plain') : ''}`;
    const n = ex.done.length + 1, later = a.queue.filter(pending).length > 1;
    const more = `<div class="row between">${a.log.length ? b('undo', 'Undo set', 'plain') : ''}${later ? b('later', 'Do later', 'plain') : ''}${b('skip', 'Skip', 'plain', 'aria-label="Skip exercise"')}${b('end', 'End', 'plain danger', 'aria-label="End workout"')}</div>`;
    const upNext = `<p class="dim">Next</p><h2>${esc(ex.name)}</h2><p class="dim">Set ${n} of ${ex.sets}${ex.type === 'reps' ? (() => { const d = draftFor(ex); return ` · ${setText(ex, d)}`; })() : ` · ${mmss(ex.secs)}`}</p>`;
    const pause = b('pause', 'Pause'), sw = b('switch', 'Switching');
    if (a.phase === 'rest') return `${top}<div class="center"><p class="accent">Rest</p><div id="timer" class="huge num">${mmss(Math.ceil(left(a)))}</div>${upNext}</div>
      <div class="row even">${b('plus', '+15 seconds')}${b('skipRest', 'Skip rest')}</div><div class="row even">${sw}${pause}</div>${more}`;
    if (a.phase === 'switch') return `${top}<div class="center"><p class="accent">Switching</p><div id="timer" class="huge num">${mmss((Date.now() - a.switchAt) / 1000)}</div>${upNext}</div>
      ${b('ready', 'Ready', 'primary big')}${pause}${more}`;
    const head = `<div class="title">${esc(ex.name)}</div><p class="dim">Set ${n} of ${ex.sets}</p>`;
    if (a.phase === 'timed') return `${top}<div class="center">${head}<div id="timer" class="huge num">${mmss(Math.ceil(left(a)))}</div></div>${b('stopTimed', 'Finish early', 'big')}${pause}`;
    if (ex.type === 'time') return `${top}<div class="center">${head}<div class="huge num">${mmss(ex.secs)}</div></div>${b('startTimed', 'Start', 'primary big')}<div class="row even">${sw}${pause}</div>${more}`;
    const l = lastFor(ex), ls = l && l.done[n - 1], tip = heavierTip(ex);
    const stepper = (k, label, v, mode) => `<div class="step">${b('step', '−', '', `data-k="${k}" data-d="-1" aria-label="Less ${label}"`)}<label><input class="num" data-draft="${k}" inputmode="${mode}" value="${v}" aria-label="${label}">${label}</label>${b('step', '+', '', `data-k="${k}" data-d="1" aria-label="More ${label}"`)}</div>`;
    return `${top}<div class="center">${head}${tip ? `<p class="tip">${tip}</p>` : ''}
      ${stepper('w', db.settings.unit, a.draft.w, 'decimal')}${stepper('r', 'reps', a.draft.r, 'numeric')}
      <p class="dim small">${ls ? `Last time: ${setText(ex, ls)}` : `Target: up to ${plural(ex.reps, 'rep')}`}</p></div>
      ${b('done', 'Done', 'primary big')}<div class="row even">${sw}${pause}</div>${more}`;
  },
  history() {
    return `<h1>History</h1>${[...db.history].reverse().map(h => `<button class="card" style="text-align:left" data-act="detail" data-id="${esc(h.id)}"><h2>${esc(h.name)}</h2><span class="dim small">${date(h.startedAt)} · ${mmss(h.duration)} · ${plural(h.exercises.reduce((n, e) => n + e.done.length, 0), 'set')}</span></button>`).join('') || '<p class="dim">Finished workouts appear here.</p>'}${nav('history')}`;
  },
  detail() {
    const h = db.history.find(x => x.id === view.id);
    return `${view.fresh ? '<p class="accent">Workout saved</p>' : ''}<h1>${esc(h.name)}</h1><p class="dim">${date(h.startedAt)}</p>
    <div class="card"><div class="row between"><span>Duration</span><b class="num">${mmss(h.duration)}</b></div><div class="row between"><span>Switching time</span><b class="num">${mmss(h.setup)}</b></div></div>
    ${h.exercises.map(e => `<div class="card"><h2>${esc(e.name)}</h2><p class="dim small">Plan ${planText(e)}</p>${e.done.map((s, i) => `<div class="row between"><span class="dim">Set ${i + 1}</span><span class="num">${setText(e, s)}</span></div>`).join('')}</div>`).join('')}
    ${view.fresh ? '' : b('deleteWorkout', 'Delete workout', 'plain danger')}${nav('history')}`;
  },
  settings() {
    const s = db.settings, seg = (act, opts) => `<div class="seg" style="width:150px">${opts.map(([v, t, on]) => b(act, t, '', `data-v="${v}" aria-pressed="${on}"`)).join('')}</div>`;
    return `<h1>Settings</h1><div class="card"><div class="row between"><span>Sound</span>${seg('sound', [['1', 'On', s.sound], ['', 'Off', !s.sound]])}</div>
    ${s.sound ? b('test', 'Test sound') : ''}<p class="dim small">The iPhone silent switch can also mute it.</p></div>
    <div class="card"><div class="row between"><span>Weight unit</span>${seg('unit', [['kg', 'kg', s.unit === 'kg'], ['lb', 'lb', s.unit === 'lb']])}</div><p class="dim small">Changes the label only. Saved numbers are not converted.</p></div>
    <div class="card"><h2>Backup</h2><p class="dim small">${db.lastBackup ? `Last exported ${ago(db.lastBackup)}.` : 'Never exported.'} Your data is stored only on this phone.</p>${b('export', 'Export backup')}${b('import', 'Import backup')}</div>${nav('settings')}`;
  }
};
function render(top) {
  if (view.name === 'workout' && !db.active) view = { name: 'home' };
  $app.innerHTML = screens[view.name]();
  if (top) scrollTo(0, 0);
}

/* ---------- actions ---------- */
async function exportBackup() {
  const { routines, history, settings } = db;
  const name = `workout-backup-${new Date().toISOString().slice(0, 10)}.json`;
  const file = new File([JSON.stringify({ app: KEY, version: 1, routines, history, settings })], name, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); }
    catch (e) { if (e.name !== 'AbortError') alert('The backup could not be exported. Please try again.'); return; }
  } else {
    const url = URL.createObjectURL(file), l = document.createElement('a');
    l.href = url; l.download = name; l.click(); setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
  db.lastBackup = Date.now(); save(); render();
}
document.getElementById('file').addEventListener('change', async ev => {
  const f = ev.target.files[0]; ev.target.value = '';
  if (!f) return;
  try {
    const d = cleanData(JSON.parse(await f.text()));
    if (!confirm(`Replace everything on this phone with this backup (${plural(d.routines.length, 'routine')}, ${plural(d.history.length, 'workout')})?`)) return;
    db = { ...db, ...d, active: null }; save(); syncWakeLock(); render();
  } catch (e) { alert('This file is not a valid workout backup.'); }
});
const swap = (l, i, j) => { [l[i], l[j]] = [l[j], l[i]]; };
const actions = {
  go: d => { view = { name: d.v }; return true; },
  detail: d => { view = { name: 'detail', id: d.id }; return true; },
  new: () => { edit = { id: '', name: '', exercises: [newExercise()] }; view = { name: 'edit' }; return true; },
  edit: d => { edit = structuredClone(db.routines.find(r => r.id === d.id)); view = { name: 'edit' }; return true; },
  cancel: () => { if (!confirm('Leave without saving changes?')) return; view = { name: 'home' }; return true; },
  type: d => { edit.exercises[d.i].type = d.v; },
  add: () => { edit.exercises.push(newExercise()); },
  remove: d => { edit.exercises.splice(d.i, 1); },
  up: d => swap(edit.exercises, +d.i, d.i - 1),
  down: d => swap(edit.exercises, +d.i, +d.i + 1),
  saveRoutine: () => {
    if (!edit.exercises.length) { alert('Add at least one exercise.'); return; }
    if (edit.exercises.some(e => !e.name.trim())) { alert('Give every exercise a name.'); return; }
    const r = { id: edit.id || uid(), name: edit.name.trim() || 'Routine', exercises: edit.exercises.map(cleanExercise) };
    const i = db.routines.findIndex(x => x.id === r.id);
    if (i < 0) db.routines.push(r); else db.routines[i] = r;
    view = { name: 'home' }; return true;
  },
  deleteRoutine: () => {
    if (!confirm('Delete this routine? Your history is kept.')) return;
    db.routines = db.routines.filter(r => r.id !== edit.id); view = { name: 'home' }; return true;
  },
  deleteWorkout: () => {
    if (!confirm('Delete this workout from your history?')) return;
    db.history = db.history.filter(h => h.id !== view.id); view = { name: 'history' }; return true;
  },
  start: d => { startWorkout(db.routines.find(r => r.id === d.id)); view = { name: 'workout' }; navigator.storage?.persist?.().catch(() => {}); return true; },
  step: d => {
    const s = db.active.draft;
    if (d.k === 'w') s.w = Math.max(0, Math.round((s.w + d.d * 2.5) * 100) / 100); else s.r = Math.max(0, s.r + +d.d);
  },
  done: () => logSet({ w: db.active.draft.w, r: db.active.draft.r, s: 0 }),
  startTimed: () => { db.active.phase = 'timed'; db.active.endAt = Date.now() + current().secs * 1000; },
  stopTimed: () => logSet({ w: 0, r: 0, s: Math.max(0, Math.round(current().secs - left(db.active))) }),
  plus: () => { db.active.endAt += 15000; },
  skipRest: toSet,
  switch: () => { const a = db.active; a.phase = 'switch'; a.endAt = 0; a.switchAt = Date.now(); },
  ready: () => { endSwitch(); toSet(); },
  pause: () => { db.active.pausedAt = Date.now(); },
  resume,
  undo,
  later: () => { const q = db.active.queue, ex = current(); q.splice(q.indexOf(ex), 1); q.push(ex); queueChanged(); },
  skip: () => { const ex = current(); if (!confirm(`Skip ${ex.name}?`)) return; ex.skipped = true; queueChanged(); },
  finish: () => { finish(); return true; },
  end: () => {
    if (!confirm(db.active.log.length ? 'End now and save the sets you completed?' : 'End now? No sets were completed, so nothing is saved.')) return;
    if (db.active.pausedAt) resume();
    finish(); return true;
  },
  sound: d => { db.settings.sound = !!d.v; },
  unit: d => { db.settings.unit = d.v; },
  test: beep,
  export: exportBackup,
  import: () => document.getElementById('file').click()
};
// A second tap landing on the freshly drawn screen must not trigger another button.
const guarded = new Set(['done', 'startTimed', 'stopTimed', 'skipRest', 'switch', 'ready', 'undo', 'finish', 'later', 'pause', 'resume', 'start']);
let guardUntil = 0;
document.addEventListener('click', ev => {
  const el = ev.target.closest('[data-act]');
  if (!el) return;
  const act = el.dataset.act;
  if (view.name === 'workout' && act !== 'step' && act !== 'plus' && Date.now() < guardUntil) return;
  if (guarded.has(act)) guardUntil = Date.now() + 400;
  unlockAudio();
  const top = actions[act](el.dataset) === true;
  save(); syncWakeLock();
  if (act !== 'export' && act !== 'import') render(top);
});
document.addEventListener('pointerdown', () => { if (flashUntil) flash(false); });
document.addEventListener('focusin', ev => { if (ev.target.dataset.draft) ev.target.select(); });
document.addEventListener('input', ev => {
  const d = ev.target.dataset;
  if (d.draft && db.active?.draft) {
    db.active.draft[d.draft] = d.draft === 'w' ? num(ev.target.value, 0, 9999, 0) : int(ev.target.value, 0, 999, 0);
    save();
  } else if (d.k && edit) (d.i === undefined ? edit : edit.exercises[d.i])[d.k] = ev.target.value;
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) { syncWakeLock(); tick(); } });
setInterval(tick, 200);
render(); syncWakeLock();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
