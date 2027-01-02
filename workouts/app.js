/* Workout tracker. All data stays on this device; none of it belongs in this public repo.

   Saved records (IndexedDB "workouts"):
     exercises {id, name, kind}                 kind: 'reps' or 'time'
     routines  {id, v, name, order, items}      saved workouts
       item    {id, ex, kind, group, n, w, r, s, at}   n sets; targets w/r/s last changed at "at"
     workouts  {id, v, status, start, end, local, name, note, routine, items}
                 status: 'active', 'done' or 'deleted' (only a marker is left, so an import won't re-add it)
                 start: the first checked set; local: the clock time where you were, "2026-01-31 18:05:00"
       item    {id, ex, name, kind, group, note, t, from, sets}
       set     {id, w, r, s, done, at}          pounds, reps, seconds
                 from Strong, when present: type (W warm-up, D drop, F failure), dist, rpe
   The workout in progress is also mirrored to localStorage, which writes instantly,
   so a refresh right after a tap can't lose that tap.
   Finished workouts, saved workouts and exercises are also copied to a private Google Sheet.
   Its address and key are typed in on the device; they must never be added to this file. */
(function () {
  'use strict';
  var V = 1, DRAFT = 'workoutDraft', PENDING = 'workoutPending', pending = [];
  var exercises = new Map(), routines = [], done = [], gone = [], active = null;
  var lastBy = new Map();            // exercise id + kind -> {at, sets} from the latest finished workout
  var view = { name: 'home' };
  var $ = function (id) { return document.getElementById(id); };
  var main = $('view');

  /* ---------- Small helpers ---------- */
  function uid() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 9); }
  function copy(x) { return JSON.parse(JSON.stringify(x)); }
  function clean(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }
  function key(s) { return clean(s).toLowerCase(); }
  function plural(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }
  function el(tag, props) {
    var e = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) {
      if (k === 'aria' || k === 'data') Object.keys(props[k]).forEach(function (a) { e.setAttribute(k + '-' + a, props[k][a]); });
      else e[k] = props[k];
    });
    for (var i = 2; i < arguments.length; i++) if (arguments[i] != null) e.append(arguments[i]);
    return e;
  }
  function button(cls, text, onclick, label) {
    var b = el('button', { type: 'button', className: cls, textContent: text, onclick: onclick });
    if (label) b.setAttribute('aria-label', label);
    return b;
  }
  function parseNum(text, whole) {
    var n = parseFloat(String(text).replace(',', '.'));
    return isNaN(n) ? null : whole ? Math.round(n) : Math.round(n * 100) / 100;
  }
  function pad(n) { return String(n).padStart(2, '0'); }
  function localTime(ms) {
    var d = new Date(ms);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
  }
  function fromLocal(text) {
    var m = String(text).match(/^(\d{4})-(\d\d)-(\d\d)[ T](\d\d):(\d\d)(?::(\d\d))?/);
    var d = m && new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
    return d && !isNaN(d) ? d.getTime() : null;
  }
  function dayText(w, time) {
    var d = new Date(fromLocal(w.local) || w.start), o = { month: 'short', day: 'numeric' };
    if (time || d.getFullYear() !== new Date().getFullYear()) o.year = 'numeric';
    if (time) { o.hour = 'numeric'; o.minute = '2-digit'; }
    return d.toLocaleString(undefined, o);
  }
  function numInput(value, whole, label, onvalue) {
    var i = el('input', { type: 'text', inputMode: whole ? 'numeric' : 'decimal', autocomplete: 'off', maxLength: 6, value: value == null ? '' : value });
    i.setAttribute('aria-label', label);
    i.oninput = function () {
      var t = i.value.replace(whole ? /\D/g : /[^\d.,]/g, '');
      if (t !== i.value) i.value = t;
      onvalue(parseNum(t, whole));
    };
    i.onfocus = function () { i.select(); };
    i.onkeydown = function (e) { if (e.key === 'Enter') i.blur(); };
    return i;
  }

  /* ---------- Saving on this device ---------- */
  var dbp = null, queue = Promise.resolve();
  function openDb() {
    if (dbp) return dbp;
    dbp = new Promise(function (ok, fail) {
      var r = indexedDB.open('workouts', 1);
      r.onupgradeneeded = function () {
        ['exercises', 'routines', 'workouts'].forEach(function (s) { r.result.createObjectStore(s, { keyPath: 'id' }); });
      };
      r.onsuccess = function () { r.result.onclose = function () { dbp = null; }; ok(r.result); };
      r.onerror = function () { fail(r.error); };
    });
    dbp.catch(function () { dbp = null; });
    return dbp;
  }
  // ops: [['put', store, record] | ['delete', store, id]]. All of them succeed, or none do.
  function attempt(ops) {
    return openDb().then(function (db) {
      return new Promise(function (ok, fail) {
        var tx = db.transaction(['exercises', 'routines', 'workouts'], 'readwrite');
        ops.forEach(function (o) { tx.objectStore(o[1])[o[0]](o[2]); });
        tx.oncomplete = function () { ok(true); };
        tx.onerror = tx.onabort = function () { fail(tx.error); };
      });
    });
  }
  /* Every change goes into a pending list in localStorage first, which is instant, then into the
     database. Whatever the database hasn't confirmed is retried with the next change or the next
     time the app opens. Resolves true once stored. */
  function keepPending() {
    try {
      if (pending.length) localStorage.setItem(PENDING, JSON.stringify(pending)); else localStorage.removeItem(PENDING);
    } catch (e) { /* the database write reports trouble */ }
  }
  function write(ops) {
    ops.forEach(function (o) {
      var id = o[2].id || o[2];
      pending = pending.filter(function (p) { return p[1] !== o[1] || (p[2].id || p[2]) !== id; });
      pending.push([o[0], o[1], copy(o[2])]);
    });
    keepPending();
    queue = queue.then(flush);
    return queue;
  }
  function flush() {
    var batch = pending;
    if (!batch.length) return true;
    // iOS can drop the database connection in the background, so retry once on a new one.
    return attempt(batch).catch(function () { dbp = null; return attempt(batch); }).then(function () {
      pending = pending.filter(function (p) { return batch.indexOf(p) < 0; });
      keepPending(); warn(''); sync(3000); return true;
    }, function () {
      warn('Your last change isn’t fully saved yet. Keep the app open and try again.'); return false;
    });
  }
  // For imports and restores: too big for the pending list, so it's all stored at once or nothing changes.
  function bulk(ops) {
    queue = queue.then(flush).then(function (ok) {
      return ok && attempt(ops).then(function () { return true; }, function () { return false; });
    });
    return queue;
  }
  function readAll() {
    return openDb().then(function (db) {
      return Promise.all(['exercises', 'routines', 'workouts'].map(function (s) {
        return new Promise(function (ok, fail) {
          var r = db.transaction(s).objectStore(s).getAll();
          r.onsuccess = function () { ok(r.result); }; r.onerror = function () { fail(r.error); };
        });
      }));
    });
  }
  function warn(text) { $('warn').textContent = text; $('warn').hidden = !text; }
  function readDraft() { try { return JSON.parse(localStorage.getItem(DRAFT)); } catch (e) { return null; } }
  function clearDraft() { try { localStorage.removeItem(DRAFT); } catch (e) { /* the database copy decides */ } }
  function stamp(rec) { rec.updated = Math.max(Date.now(), (rec.updated || 0) + 1); return rec; }

  function saveActive() {
    hideToast();
    stamp(active);
    try { localStorage.setItem(DRAFT, JSON.stringify(active)); } catch (e) { /* the database write below reports trouble */ }
    return write([['put', 'workouts', active]]);
  }
  function saveRoutine(r) { hideToast(); return write([['put', 'routines', stamp(r)]]); }

  function load() {
    return readAll().then(function (res) {
      exercises = new Map(res[0].map(function (x) { return [x.id, x]; }));
      routines = res[1];
      done = res[2].filter(function (w) { return w.status === 'done'; });
      gone = res[2].filter(function (w) { return w.status === 'deleted'; });
      active = res[2].filter(function (w) { return w.status === 'active'; })
        .sort(function (a, b) { return b.updated - a.updated; })[0] || null;
      var d = readDraft();
      if (d && d.status === 'active') {
        if (done.some(function (w) { return w.id === d.id; })) clearDraft();
        else if (!active || d.updated > active.updated) { active = d; write([['put', 'workouts', d]]); }
      }
      // An exercise added moments before a refresh may only exist in the draft.
      if (active) active.items.forEach(function (it) {
        if (!exercises.has(it.ex)) putExercise({ id: it.ex, name: it.name, kind: it.kind });
      });
      indexLast();
    });
  }
  function indexLast() {
    done.sort(function (a, b) { return a.start - b.start; });
    lastBy.clear();
    done.forEach(function (w) {
      var mine = new Map();
      w.items.forEach(function (it) {
        var k = it.ex + it.kind; mine.set(k, (mine.get(k) || []).concat(it.sets));
      });
      mine.forEach(function (sets, k) { if (sets.length) lastBy.set(k, { at: w.end || w.start, sets: sets }); });
    });
  }

  /* ---------- Exercises ---------- */
  function exName(id) { var x = exercises.get(id); return x ? x.name : 'Exercise'; }
  function findExercise(name) {
    var k = key(name), hit = null;
    exercises.forEach(function (x) { if (key(x.name) === k) hit = x; });
    return hit;
  }
  function putExercise(x) { stamp(x); exercises.set(x.id, x); write([['put', 'exercises', x]]); return x; }
  function getExercise(name, kind) {
    return findExercise(name) || putExercise({ id: uid(), name: clean(name), kind: kind || 'reps' });
  }
  // "DB Overhead Press" should be recognized as "Overhead Press (Dumbbell)".
  var SHORT = { db: 'dumbbell', bb: 'barbell', kb: 'kettlebell', bw: 'bodyweight', ohp: 'overhead press' };
  function words(name) {
    var t = key(name).replace(/[^a-z0-9]+/g, ' ').trim().split(' ').map(function (w) { return SHORT[w] || w; }).join(' ');
    return new Set(t.split(' ').map(function (w) { return w.length > 3 ? w.replace(/s$/, '') : w; }));
  }
  function similar(name) {
    var a = words(name), best = null, score = 0.59;
    exercises.forEach(function (x) {
      var b = words(x.name), both = 0;
      a.forEach(function (w) { if (b.has(w)) both++; });
      var s = both / (a.size + b.size - both);
      if (s > score) { score = s; best = x; }
    });
    return best;
  }

  /* ---------- Sheets and undo ---------- */
  function sheet(title, up) {
    var d = el('dialog', { className: up ? 'up' : '' }, el('h2', { textContent: title }));
    d.setAttribute('aria-label', title);
    d.onclick = function (e) { if (e.target === d) d.close(); };
    d.onclose = function () { d.remove(); };
    document.body.append(d);
    return d;
  }
  // choices: [label, action, style]
  function choose(title, choices) {
    var d = sheet(title);
    choices.forEach(function (c) {
      if (c) d.append(button('btn wide ' + (c[2] || ''), c[0], function () { d.close(); if (c[1]) c[1](); }));
    });
    d.showModal();
  }
  // onsave returns an error message to keep the sheet open.
  function ask(title, value, save, onsave, other) {
    var d = sheet(title, true), i = el('input', { className: 'field', value: value || '', autocomplete: 'off', maxLength: 500 }), m = el('p', { className: 'msg' });
    i.setAttribute('aria-label', title);
    function go() { var err = onsave(clean(i.value)); if (err) m.textContent = err; else d.close(); }
    i.onkeydown = function (e) { if (e.key === 'Enter') { e.preventDefault(); go(); } };
    d.append(i, m, button('btn main wide', save, go));
    if (other) d.append(button('btn wide', other[0], function () { d.close(); other[1](); }));
    d.showModal(); i.focus();
  }
  function pickExercise(title, onpick) {
    var d = sheet(title, true), i = el('input', { className: 'field', placeholder: 'Exercise name', autocomplete: 'off', maxLength: 80 }), list = el('div', { className: 'pick' });
    i.setAttribute('aria-label', 'Exercise name');
    var recent = function (x) { return Math.max((lastBy.get(x.id + 'reps') || { at: 0 }).at, (lastBy.get(x.id + 'time') || { at: 0 }).at); };
    var all = Array.from(exercises.values()).sort(function (a, b) { return recent(b) - recent(a) || a.name.localeCompare(b.name); });
    function pick(x) { d.close(); onpick(x); }
    function draw() {
      var q = key(i.value); list.textContent = '';
      if (q && !findExercise(q)) list.append(button('', 'Add “' + clean(i.value) + '”', function () { pick(getExercise(i.value)); }));
      all.filter(function (x) { return q.split(' ').every(function (w) { return key(x.name).indexOf(w) > -1; }); })
        .forEach(function (x) { list.append(button('', x.name, function () { pick(x); })); });
    }
    i.oninput = draw;
    i.onkeydown = function (e) { if (e.key === 'Enter' && clean(i.value)) { e.preventDefault(); pick(getExercise(i.value)); } };
    d.append(i, list); draw(); d.showModal(); i.focus();
  }
  var toastTimer;
  function hideToast() { clearTimeout(toastTimer); $('toast').hidden = true; }
  function toast(text, undo) {
    hideToast();
    $('toast').firstChild.textContent = text;
    $('toast').lastChild.hidden = !undo;
    $('toast').lastChild.onclick = function () { hideToast(); undo(); };
    $('toast').hidden = false;
    toastTimer = setTimeout(hideToast, 7000);
  }

  /* ---------- Screens ---------- */
  function show(name, props) { hideToast(); view = Object.assign({ name: name }, props); render(); window.scrollTo(0, 0); }
  function render() {
    $('nav').hidden = view.name !== 'home';
    main.textContent = '';
    ({ home: drawHome, workout: drawWorkout, edit: drawEdit, paste: drawPaste, history: drawHistory, past: drawPast, fix: drawFix, backup: drawBackup })[view.name]();
  }
  function topBar(title, back, right) {
    return el('div', { className: 'top' }, button('icon', '‹', back, 'Back'), el('h1', { textContent: title }), right);
  }

  /* Start */
  function saved() { return routines.filter(function (r) { return !r.deleted; }).sort(function (a, b) { return a.order - b.order; }); }
  function nextOrder() { return routines.reduce(function (m, r) { return Math.max(m, r.order + 1); }, 0); }
  function drawHome() {
    main.append(el('h1', { textContent: 'Workout Tracker' }));
    if (active) main.append(button('btn main wide', 'Resume ' + active.name, function () { show('workout'); }));
    var list = saved(), ul = el('ul', { className: 'saved' });
    list.forEach(function (r, i) {
      // Workouts from Strong aren't tied to a saved workout, so those match by name.
      var past = done.filter(function (w) { return w.routine ? w.routine === r.id : key(w.name) === key(r.name); }).pop();
      var when = past && el('small', { textContent: dayText(past) });
      var go = button('go', '', function () { start(r); }); go.append(el('span', { textContent: r.name || 'Workout' }), when || '');
      ul.append(el('li', {}, go, button('icon', '⋯', function () { savedMenu(r, i, list); }, 'Options for ' + r.name)));
    });
    main.append(el('button', { type: 'button', id: 'sheetWarn', className: 'btn wide danger', hidden: !sheetTrouble(), textContent: 'Google Sheet backup isn’t working', onclick: function () { show('backup'); } }));
    main.append(el('h2', { textContent: 'Start Workout' }), list.length ? ul : el('p', { className: 'empty', textContent: 'No saved workouts yet.' }));
    main.append(el('div', { className: 'row' },
      button('btn', 'New', function () { show('edit', { routine: { id: uid(), v: V, name: '', order: nextOrder(), items: [] } }); }),
      button('btn', 'Add from Claude', function () { show('paste'); })), el('div', { className: 'row' },
      button('btn', 'History', function () { show('history'); }),
      button('btn', 'Backup', function () { show('backup'); })));
  }
  function savedMenu(r, i, list) {
    function swap(other) {
      var o = r.order; r.order = other.order; other.order = o;
      hideToast(); write([['put', 'routines', stamp(r)], ['put', 'routines', stamp(other)]]); render();
    }
    choose(r.name, [
      ['Edit', function () { show('edit', { routine: r }); }],
      ['Duplicate', function () {
        var c = copy(r); c.id = uid(); c.name = r.name + ' copy'; c.updated = 0;
        c.items.forEach(function (it) { it.id = uid(); });
        // Place it right after the original.
        var ops = []; c.order = r.order + 1;
        routines.forEach(function (x) { if (x.order > r.order) { x.order++; ops.push(['put', 'routines', stamp(x)]); } });
        routines.push(c); ops.push(['put', 'routines', stamp(c)]); hideToast(); write(ops); render();
      }],
      i > 0 && ['Move up', function () { swap(list[i - 1]); }],
      i < list.length - 1 && ['Move down', function () { swap(list[i + 1]); }],
      ['Delete', function () {
        r.deleted = true; saveRoutine(r); render();
        toast('Deleted ' + r.name, function () { r.deleted = false; saveRoutine(r); render(); });
      }, 'danger']
    ]);
  }

  /* Workout in progress */
  function newSet() { return { id: uid(), w: null, r: null, s: null, done: false, at: null }; }
  function newSets(n) { var a = []; while (n-- > 0) a.push(newSet()); return a; }
  function newItem(x, n) {
    return { id: uid(), ex: x.id, name: x.name, kind: x.kind, group: null, note: '', t: null, from: null, sets: newSets(n) };
  }
  function shape(w) { return JSON.stringify(w.items.map(function (it) { return [it.ex, it.kind, it.sets.length]; })); }
  function start(r) {
    if (active) {
      choose(active.name + ' is still in progress', [
        ['Resume it', function () { show('workout'); }, 'main'],
        ['Discard it and start ' + r.name, function () { discard(); start(r); }, 'danger']
      ]);
      return;
    }
    active = { id: uid(), v: V, status: 'active', start: Date.now(), end: null, local: localTime(Date.now()), note: '', name: r.name, routine: r.id, items: [] };
    active.items = r.items.map(function (it) {
      var x = newItem({ id: it.ex, name: exName(it.ex), kind: it.kind }, it.n);
      x.group = it.group; x.from = it.id; x.t = { w: it.w, r: it.r, s: it.s, at: it.at };
      return x;
    });
    active.plan = shape(active);
    saveActive(); show('workout');
  }
  function discard() {
    clearDraft();
    write([['delete', 'workouts', active.id]]);
    active = null;
  }
  function unit(it) { return it.kind === 'time' ? 's' : 'r'; }
  // A checked set counts only if it has reps or seconds.
  function counts(it, s) { return s.done && s[unit(it)] != null; }

  /* The light numbers in each box: last time's, unless the plan was changed more recently.
     Extra sets follow the set above them. */
  function hint(it, i) {
    var u = unit(it), last = lastBy.get(it.ex + it.kind), t = it.t || {};
    var l = last && last.sets[i], fresh = !last || t.at > last.at;
    var up = null;
    if (i > 0) { var p = it.sets[i - 1], h = hint(it, i - 1); up = { w: p.w != null ? p.w : h.w, u: p[u] != null ? p[u] : h.u }; }
    function first() { for (var k = 0; k < arguments.length; k++) if (arguments[k] != null) return arguments[k]; return null; }
    var a = { w: t.w, u: t[u] }, b = l ? { w: l.w, u: l[u] || null } : up || {};
    return fresh ? { w: first(a.w, b.w), u: first(a.u, b.u) } : { w: first(b.w), u: first(b.u, a.u) };
  }
  function lastText(it, i) {
    var last = lastBy.get(it.ex + it.kind), s = last && last.sets[i];
    return s && s[unit(it)] ? setText(it, s) : '–';
  }
  function setText(it, s) { return (s.w ? s.w + ' × ' : '') + (it.kind === 'time' ? s.s + 's' : s.r); }

  function drawWorkout() {
    if (!active) { show('home'); return; }
    main.append(topBar('Workout #' + (done.length + 1) + ' · ' + active.name, function () { show('home'); }, button('btn main', 'Finish', finish)));
    if (active.items.length) main.append(el('div', { className: 'set cols' }, el('span'), el('span', { textContent: 'Last' }), el('span', { textContent: 'lb' }), el('span', { textContent: 'Reps' }), el('span')));
    active.items.forEach(function (it) { main.append(drawItem(it)); });
    main.append(el('div', { className: 'row' },
      button('btn', 'Add exercise', function () {
        pickExercise('Add exercise', function (x) {
          var last = lastBy.get(x.id + x.kind);
          active.items.push(newItem(x, last ? last.sets.length : 2)); saveActive(); render();
          main.lastChild.scrollIntoView({ block: 'end' });
        });
      }),
      button('btn danger', 'Discard', function () {
        choose('Discard this workout? This can’t be undone.', [['Discard workout', function () { discard(); show('home'); }, 'danger'], ['Keep going', null]]);
      })));
  }
  function drawItem(it) {
    var name = exName(it.ex), u = unit(it), rows = [];
    var box = el('section', { className: 'ex' },
      el('div', { className: 'name' }, el('b', { textContent: name }), button('icon', '⋯', function () { itemMenu(it); }, 'Options for ' + name)),
      it.note ? el('p', { className: 'note', textContent: it.note }) : null);
    function refresh() {
      rows.forEach(function (r, i) {
        var s = it.sets[i], h = hint(it, i);
        r.w.placeholder = h.w == null ? '' : h.w;
        r.u.placeholder = h.u == null ? (u === 's' ? 'sec' : '') : h.u + (u === 's' ? 's' : '');
        r.box.classList.toggle('done', s.done);
        r.check.setAttribute('aria-pressed', s.done);
      });
    }
    it.sets.forEach(function (s, i) {
      var label = name + ' set ' + (i + 1), r = {};
      r.w = numInput(s.w, false, label + ' pounds', function (v) { s.w = v; saveActive(); refresh(); });
      r.u = numInput(s[u], true, label + (u === 's' ? ' seconds' : ' reps'), function (v) { s[u] = v; saveActive(); refresh(); });
      // Clearing the reps of a checked set unchecks it, once you leave the box.
      r.u.onblur = function () { if (s.done && s[u] == null) { s.done = false; s.at = null; saveActive(); refresh(); } };
      r.check = button('check', '', function () {
        if (s.done) { s.done = false; s.at = null; }
        else {
          var h = hint(it, i), v = s[u] != null ? s[u] : h.u;
          if (v == null) { r.u.focus(); return; }
          s[u] = v; if (s.w == null) s.w = h.w;
          // The clock starts with the first checked set, so opening a workout early doesn't count.
          if (!active.items.some(function (x) { return x.sets.some(function (y) { return y.done; }); })) {
            active.start = Date.now(); active.local = localTime(active.start);
          }
          s.done = true; s.at = Date.now();
          r.w.value = s.w == null ? '' : s.w; r.u.value = v;
          if (document.activeElement && document.activeElement.tagName === 'INPUT') document.activeElement.blur();
        }
        saveActive(); refresh();
      }, label + ' done');
      r.check.append(el('i'));
      r.box = el('div', { className: 'set' }, el('span', { className: 'n', textContent: i + 1 }),
        el('span', { className: 'last', textContent: lastText(it, i) }), el('label', { className: 'num' }, r.w), el('label', { className: 'num' }, r.u), r.check);
      rows.push(r); box.append(r.box);
    });
    refresh();
    return box;
  }
  // Make a change to the workout that can be undone.
  function change(text, fn) {
    var before = copy(active); fn(); saveActive(); render();
    if (text) toast(text, function () { active = before; saveActive(); render(); });
  }
  function move(items, it, by) { var i = items.indexOf(it); items.splice(i, 1); items.splice(i + by, 0, it); }
  function renameExercise(id, after) {
    ask('Rename everywhere, including history', exName(id), 'Rename', function (name) {
      if (!name) return 'Type a name.';
      var other = findExercise(name);
      if (other && other.id !== id) return 'You already have an exercise with that name.';
      var x = exercises.get(id); x.name = name; putExercise(x); after();
    });
  }
  function itemMenu(it) {
    var items = active.items, i = items.indexOf(it), name = exName(it.ex);
    choose(name, [
      ['Add set', function () { change('', function () { it.sets.push(newSet()); }); }],
      it.sets.length > 1 && ['Remove last set', function () { change('Removed a set', function () { it.sets.pop(); }); }],
      ['Swap exercise', function () {
        pickExercise('Swap ' + name + ' for', function (x) {
          if (x.id === it.ex) return;
          change('Swapped ' + name, function () {
            // Sets already done stay with the exercise they were done on.
            var kept = it.sets.filter(function (s) { return s.done; }), y = newItem(x, Math.max(1, it.sets.length - kept.length));
            y.group = it.group;
            if (kept.length) { it.sets = kept; items.splice(i + 1, 0, y); } else items[i] = y;
          });
        });
      }],
      [it.note ? 'Edit note' : 'Add note', function () {
        ask('Note for ' + name, it.note, 'Save', function (t) { it.note = t; saveActive(); render(); });
      }],
      [it.kind === 'time' ? 'Track reps' : 'Track seconds', function () { change('', function () { setKind(it); }); }],
      i > 0 && ['Move up', function () { change('', function () { move(items, it, -1); }); }],
      i < items.length - 1 && ['Move down', function () { change('', function () { move(items, it, 1); }); }],
      ['Rename', function () { renameExercise(it.ex, function () { it.name = exName(it.ex); saveActive(); render(); }); }],
      ['Remove', function () { change('Removed ' + name, function () { items.splice(items.indexOf(it), 1); }); }, 'danger']
    ]);
  }
  function setKind(it) {
    it.kind = it.kind === 'time' ? 'reps' : 'time';
    (it.sets || []).forEach(function (s) { if (s[unit(it)] == null) { s.done = false; s.at = null; } });
    var x = exercises.get(it.ex); x.kind = it.kind; putExercise(x);
  }

  function finish() {
    var checked = 0, left = 0;
    active.items.forEach(function (it) { it.sets.forEach(function (s) { if (counts(it, s)) checked++; else left++; }); });
    if (!checked) {
      choose('No sets are checked yet', [['Keep going', null, 'main'], ['Discard workout', function () { discard(); show('home'); }, 'danger']]);
    } else if (left) {
      choose(plural(left, 'set') + ' not checked', [['Finish without ' + (left === 1 ? 'it' : 'them'), finishPlan, 'main'], ['Keep going', null]]);
    } else finishPlan();
  }
  function finishPlan() {
    var r = routines.find(function (x) { return x.id === active.routine && !x.deleted; });
    if (r && shape(active) !== active.plan) {
      choose('Change ' + r.name + ' to match today?', [
        ['Update saved workout', function () { complete(routineFrom(r, active.items)); }, 'main'],
        ['Leave it as it was', function () { complete(); }]
      ]);
    } else if (!r) {
      ask('Save this workout for next time?', active.name === 'Workout' ? '' : active.name, 'Save and finish', function (name) {
        if (!name) return 'Type a name, or just finish.';
        var made = routineFrom({ id: uid(), v: V, name: name, order: nextOrder(), items: [] }, active.items);
        active.name = name; active.routine = made.id; complete(made);
      }, ['Just finish', function () { complete(); }]);
    } else complete();
  }
  // The saved workout with these exercises and set counts. Targets are kept where they still apply.
  function routineFrom(r, items) {
    var c = copy(r);
    c.items = items.filter(function (it) { return it.sets.length; }).map(function (it) {
      var old = r.items.find(function (o) { return o.id === it.from && o.ex === it.ex && o.kind === it.kind; });
      return Object.assign({ id: uid(), ex: it.ex, group: it.group, w: null, r: null, s: null, at: 0 }, old, { kind: it.kind, n: it.sets.length });
    });
    return c;
  }
  var finishing = false;
  function complete(routine) {
    if (finishing || !active) return;
    finishing = true;
    var w = copy(active), latest = 0;
    delete w.plan;
    w.items.forEach(function (it) {
      it.name = exName(it.ex);
      it.sets = it.sets.filter(function (s) { return counts(it, s); });
      it.sets.forEach(function (s) { latest = Math.max(latest, s.at); });
    });
    w.items = w.items.filter(function (it) { return it.sets.length; });
    w.status = 'done';
    // Forgot to tap Finish? Use the time of the last set instead of now.
    w.end = Date.now() - latest > 30 * 60e3 ? latest : Date.now();
    var ops = [['put', 'workouts', stamp(w)]];
    if (routine) ops.push(['put', 'routines', stamp(routine)]);
    write(ops).then(function (ok) {
      finishing = false;
      if (!ok) return;               // The workout stays open and the warning is showing.
      clearDraft(); active = null; done.push(w); indexLast();
      if (routine) { routines = routines.filter(function (x) { return x.id !== routine.id; }); routines.push(routine); }
      sync(0);                       // right away, since the phone is about to be put away
      show('home');
    });
  }

  /* Edit a saved workout. Every change saves as you make it. */
  function drawEdit() {
    var r = view.routine;
    function keep() {
      if (routines.indexOf(r) < 0) routines.push(r);
      saveRoutine(r);
    }
    function leave() {
      if (routines.indexOf(r) > -1 && !clean(r.name)) { r.name = 'Workout'; saveRoutine(r); }
      show('home');
    }
    var name = el('input', { className: 'field', value: r.name, placeholder: 'Workout name', autocomplete: 'off', maxLength: 60 });
    name.setAttribute('aria-label', 'Workout name');
    name.oninput = function () { r.name = name.value; keep(); };
    main.append(topBar('Saved workout', leave, button('btn main', 'Done', leave)), name);
    r.items.forEach(function (it) {
      var n = exName(it.ex), u = unit(it), count = el('span', { className: 'count', textContent: plural(it.n, 'set') });
      function sets(by) { it.n = Math.min(20, Math.max(1, it.n + by)); count.textContent = plural(it.n, 'set'); keep(); }
      function target(f) { return function (v) { it[f] = v; it.at = Date.now(); keep(); }; }
      var reps = numInput(it[u], true, n + (u === 's' ? ' target seconds' : ' target reps'), target(u)), lb = numInput(it.w, false, n + ' target pounds', target('w'));
      reps.placeholder = u === 's' ? 'sec' : 'reps'; lb.placeholder = 'lb';
      main.append(el('section', { className: 'ex' },
        el('div', { className: 'name' }, el('b', { textContent: n }), button('icon', '⋯', function () { planMenu(r, it, keep); }, 'Options for ' + n)),
        el('div', { className: 'plan' }, button('step', '−', function () { sets(-1); }, 'Fewer sets of ' + n), count, button('step', '+', function () { sets(1); }, 'More sets of ' + n),
          el('span', { textContent: '×' }), el('label', { className: 'num' }, reps), el('span', { textContent: u === 's' ? 's at' : 'at' }), el('label', { className: 'num' }, lb))));
    });
    main.append(el('div', { className: 'row' }, button('btn', 'Add exercise', function () {
      pickExercise('Add exercise', function (x) {
        r.items.push({ id: uid(), ex: x.id, kind: x.kind, group: null, n: 2, w: null, r: null, s: null, at: 0 }); keep(); render();
        main.lastChild.scrollIntoView({ block: 'end' });
      });
    })));
  }
  function planMenu(r, it, keep) {
    var i = r.items.indexOf(it), name = exName(it.ex);
    function then(fn) { return function () { fn(); keep(); render(); }; }
    choose(name, [
      ['Swap exercise', function () {
        pickExercise('Swap ' + name + ' for', function (x) {
          if (x.id === it.ex) return;
          Object.assign(it, { ex: x.id, kind: x.kind, w: null, r: null, s: null, at: 0 }); keep(); render();
        });
      }],
      [it.kind === 'time' ? 'Track reps' : 'Track seconds', then(function () { setKind(it); })],
      i > 0 && ['Move up', then(function () { move(r.items, it, -1); })],
      i < r.items.length - 1 && ['Move down', then(function () { move(r.items, it, 1); })],
      ['Rename', function () { renameExercise(it.ex, render); }],
      ['Remove', function () {
        r.items.splice(i, 1); keep(); render();
        toast('Removed ' + name, function () { r.items.splice(i, 0, it); keep(); render(); });
      }, 'danger']
    ]);
  }

  /* Workouts written by Claude:  exercise | sets x reps (or 45s) | weight
     The request copied for Claude is built here from what's on this device. It goes nowhere but the clipboard. */
  function claudeRequest() {
    var did = [];
    exercises.forEach(function (x) {
      ['reps', 'time'].forEach(function (kind) {
        var last = lastBy.get(x.id + kind), it = { kind: kind }, sets = last ? last.sets.filter(function (s) { return s[unit(it)]; }) : [];
        if (sets.length) did.push({ at: last.at, text: x.name + ': ' + sets.map(function (s) { return setText(it, s); }).join(', ') + ' (' + localTime(last.at).slice(0, 7) + ')' });
      });
    });
    did.sort(function (a, b) { return b.at - a.at; });
    var now = saved().map(function (r) { return r.name + ': ' + r.items.map(function (it) { return exName(it.ex) + ' ' + it.n + ' sets'; }).join(', '); });
    return ['Write me a set of workouts. I repeat the same ones for months and add weight or reps as I get stronger, so choose starting numbers I can build on.',
      'First ask me what equipment I have, how many days a week I train, and anything to avoid. Then write the workouts.', '',
      'Put all the workouts in one code block, with nothing else in it, in exactly this format:', '',
      'Workout: Dumbbells A', 'Goblet Squat | 3 x 10 | 35', 'Dead Bug | 2 x 12', 'Plank | 2 x 45s', '',
      'Each line is: exercise | sets x reps (or seconds) | pounds. Use one number for reps, not a range. Leave off the pounds if there is no weight.',
      'If an exercise is in my list below, spell it exactly the same way so my history carries over.']
      .concat(now.length ? ['', 'My workouts now:'] : [], now, did.length ? ['', 'What I did last time for each exercise (pounds × reps, or seconds):'] : [], did.map(function (d) { return d.text; })).join('\n');
  }
  function copyRequest() {
    var text = claudeRequest();
    (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(function () { toast('Copied. Paste it into a Claude chat.'); }, function () {
      var d = sheet('Copy this into a Claude chat', true), box = el('textarea', { className: 'field', readOnly: true, value: text });
      box.setAttribute('aria-label', 'Request for Claude');
      d.append(box, button('btn wide', 'Done', function () { d.close(); })); d.showModal(); box.focus(); box.select();
    });
  }
  function parsePaste(text) {
    var out = [], bad = [], cur = null;
    // A whole reply copied at once: only the code blocks matter.
    var blocks = text.match(/```[^\n]*\n[\s\S]*?```/g);
    if (blocks) text = blocks.map(function (b) { return b.replace(/^```[^\n]*\n/, '').replace(/```$/, ''); }).join('\n');
    text.split(/\r?\n/).forEach(function (raw) {
      var line = clean(raw.replace(/\*\*|`/g, '').replace(/^\s*(?:[-•*]\s+|\d+[.)]\s+|#+\s+)/, ''));
      if (!line) return;
      var head = line.match(/^workout\s*:\s*(.+)$/i);
      if (head) { cur = { name: head[1].slice(0, 60), items: [] }; out.push(cur); return; }
      var p = line.split('|').map(clean);
      var m = (p[1] || '').match(/^(\d+)\s*[x×]\s*(\d+)(?:\s*[-–]\s*\d+)?\s*(s|sec|secs|seconds)?(?:\s+reps?)?$/i);
      var w = (p[2] || '').match(/^(?:(\d+(?:\.\d+)?)\s*(?:lbs?)?)?$/i);
      if (!p[0] || p.length > 3 || !m || !w || +m[1] < 1 || +m[1] > 20) { bad.push(line); return; }
      if (!cur) { cur = { name: 'Workout', items: [] }; out.push(cur); }
      cur.items.push({ name: p[0].slice(0, 80), n: +m[1], kind: m[3] ? 'time' : 'reps', u: +m[2], w: w[1] ? +w[1] : null });
    });
    return { list: out.filter(function (x) { return x.items.length; }), bad: bad };
  }
  function drawPaste() {
    var box = el('textarea', { className: 'field', spellcheck: false, placeholder: 'Paste Claude’s answer here\n\nWorkout: Dumbbells A\nGoblet Squat | 3 x 10 | 35\nDead Bug | 2 x 12\nPlank | 2 x 45s' });
    box.setAttribute('aria-label', 'Workouts to paste');
    var pre = el('div', { className: 'pre' }), save = button('btn main', 'Save', keep), res;
    function draw() {
      res = parsePaste(box.value); pre.textContent = '';
      save.disabled = !res.list.length || !!res.bad.length;
      res.bad.forEach(function (b) { pre.append(el('p', { className: 'msg', textContent: 'Can’t read: ' + b })); });
      res.list.forEach(function (w) {
        pre.append(el('h2', { textContent: w.name }));
        w.items.forEach(function (it) {
          var known = findExercise(it.name), like = known ? null : similar(it.name);
          var row = el('div', {}, el('span', { textContent: (known ? known.name : it.name) + (known ? '' : ' (new)') }),
            el('span', { textContent: it.n + ' × ' + it.u + (it.kind === 'time' ? 's' : '') + (it.w ? ' at ' + it.w : '') }));
          if (like) row.append(button('btn', 'Use ' + like.name + ' instead', function () {
            box.value = box.value.split('\n').map(function (l) {
              var c = l.indexOf('|'), at = l.indexOf(it.name);
              return at > -1 && at < c && key(l.slice(at, c).replace(/\*\*|`/g, '')) === key(it.name) ? l.slice(0, at) + like.name + ' ' + l.slice(c) : l;
            }).join('\n');
            draw();
          }));
          pre.append(row);
        });
      });
    }
    function keep() {
      var clash = res.list.filter(function (w) { return saved().some(function (r) { return key(r.name) === key(w.name); }); });
      if (!clash.length) { store(false); return; }
      choose('You already have ' + clash.map(function (w) { return w.name; }).join(', '), [
        ['Replace', function () { store(true); }, 'main'], ['Keep both', function () { store(false); }]
      ]);
    }
    function store(replace) {
      var now = Date.now(), ops = [];
      res.list.forEach(function (w) {
        var r = replace && saved().find(function (x) { return key(x.name) === key(w.name); });
        if (!r) { r = { id: uid(), v: V, name: w.name, order: nextOrder(), items: [] }; routines.push(r); }
        r.items = w.items.map(function (it) {
          var x = getExercise(it.name, it.kind), time = it.kind === 'time';
          return { id: uid(), ex: x.id, kind: it.kind, group: null, n: it.n, w: it.w, r: time ? null : it.u, s: time ? it.u : null, at: now };
        });
        ops.push(['put', 'routines', stamp(r)]);
      });
      write(ops); show('home');
    }
    box.oninput = draw;
    main.append(topBar('Add from Claude', function () { show('home'); }, save), button('btn wide', 'Copy request for Claude', copyRequest), box, pre);
    draw();
  }

  /* History */
  var historyY = 0;
  function drawHistory() {
    main.append(topBar('History', function () { historyY = 0; show('home'); }));
    if (!done.length) main.append(el('p', { className: 'empty', textContent: 'No finished workouts yet.' }));
    var ul = el('ul', { className: 'saved past' });
    for (var i = done.length - 1; i >= 0; i--) ul.append(historyRow(done[i], i + 1));
    main.append(ul);
  }
  function historyRow(w, n) {
    var go = button('go', '', function () { historyY = window.scrollY; show('past', { id: w.id }); });
    go.append(el('b', { textContent: '#' + n }), el('span', { textContent: w.name }), el('small', { textContent: dayText(w) }));
    return el('li', {}, go);
  }
  function backToHistory() { var y = historyY; show('history'); window.scrollTo(0, y); }
  function pastWorkout() { return done.find(function (w) { return w.id === view.id; }); }

  function drawPast() {
    var w = pastWorkout();
    main.append(topBar('#' + (done.indexOf(w) + 1) + ' · ' + w.name, backToHistory, button('btn', 'Edit', function () { show('fix', { id: w.id, copy: copy(w) }); })),
      el('p', { className: 'when', textContent: dayText(w, true) }));
    if (w.note) main.append(el('p', { className: 'when', textContent: w.note }));
    w.items.forEach(function (it) {
      main.append(el('section', { className: 'ex did' }, el('b', { textContent: exName(it.ex) }),
        el('p', { textContent: it.sets.map(function (s) { return setText(it, s); }).join(', ') }),
        it.note ? el('p', { className: 'note', textContent: it.note }) : null));
    });
    main.append(el('div', { className: 'row' },
      button('btn', 'Make saved workout', function () {
        ask('Name for the saved workout', w.name, 'Save', function (name) {
          if (!name) return 'Type a name.';
          if (saved().some(function (r) { return key(r.name) === key(name); })) return 'You already have a saved workout with that name.';
          var r = routineFrom({ id: uid(), v: V, name: name, order: nextOrder(), items: [] }, w.items);
          routines.push(r); saveRoutine(r); toast('Saved ' + name);
        });
      }),
      button('btn danger', 'Delete', function () {
        var marker = { id: w.id, v: V, status: 'deleted', updated: w.updated };
        done.splice(done.indexOf(w), 1); gone.push(marker); indexLast();
        write([['put', 'workouts', stamp(marker)]]); backToHistory();
        toast('Deleted ' + w.name + ', ' + dayText(w), function () {
          gone.splice(gone.indexOf(marker), 1); done.push(w); indexLast();
          w.updated = marker.updated; write([['put', 'workouts', stamp(w)]]);
          if (view.name === 'history' || view.name === 'home') render();
        });
      })));
  }

  /* Fix a past workout. Works on a copy; nothing changes until Save. */
  function drawFix() {
    var w = view.copy, was = view.was || (view.was = JSON.stringify(w)), msg = el('p', { className: 'msg' });
    function leave() {
      if (JSON.stringify(w) === was) { show('past', { id: w.id }); return; }
      choose('Save your changes?', [['Save', save, 'main'], ['Don’t save', function () { show('past', { id: w.id }); }, 'danger'], ['Keep editing', null]]);
    }
    function save() {
      var c = copy(w);
      c.items.forEach(function (it) {
        it.name = exName(it.ex);
        it.sets = it.sets.filter(function (s) { return s[unit(it)] != null; });
        it.sets.forEach(function (s) { s.done = true; });
      });
      c.items = c.items.filter(function (it) { return it.sets.length; });
      if (!c.items.length) { msg.textContent = 'Fill in at least one set, or go back and delete the workout.'; msg.scrollIntoView({ block: 'center' }); return; }
      c.name = clean(c.name) || 'Workout';
      done[done.findIndex(function (x) { return x.id === c.id; })] = c; indexLast();
      write([['put', 'workouts', stamp(c)]]); show('past', { id: c.id });
    }
    function redraw() { var y = window.scrollY; render(); window.scrollTo(0, y); }
    var name = el('input', { className: 'field', value: w.name, autocomplete: 'off', maxLength: 60, oninput: function () { w.name = name.value; } });
    name.setAttribute('aria-label', 'Workout name');
    var when = el('input', { className: 'field', type: 'datetime-local', value: (w.local || localTime(w.start)).slice(0, 16).replace(' ', 'T') });
    when.setAttribute('aria-label', 'Start time');
    var length = Math.round((w.end - w.start) / 60e3);
    when.onchange = function () {
      var t = fromLocal(when.value); if (t == null) return;
      w.end = t + (w.end - w.start); w.start = t; w.local = localTime(t);
    };
    var mins = numInput(length, true, 'Minutes', function (v) { w.end = w.start + (v || 0) * 60e3; });
    main.append(topBar('Edit workout', leave, button('btn main', 'Save', save)), msg, name,
      el('div', { className: 'plan' }, when, el('label', { className: 'num' }, mins), el('span', { textContent: 'min' })));
    w.items.forEach(function (it, at) {
      var n = exName(it.ex), u = unit(it);
      var box = el('section', { className: 'ex' }, el('div', { className: 'name' }, el('b', { textContent: n }), button('icon', '⋯', function () {
        choose(n, [
          ['Add set', function () { var s = newSet(), l = it.sets[it.sets.length - 1]; if (l) s.w = l.w; it.sets.push(s); redraw(); }],
          ['Swap exercise', function () { pickExercise('Swap ' + n + ' for', function (x) { it.ex = x.id; it.name = x.name; redraw(); }); }],
          [it.note ? 'Edit note' : 'Add note', function () { ask('Note for ' + n, it.note, 'Save', function (t) { it.note = t; redraw(); }); }],
          ['Remove', function () { w.items.splice(at, 1); redraw(); }, 'danger']
        ]);
      }, 'Options for ' + n)), it.note ? el('p', { className: 'note', textContent: it.note }) : null);
      it.sets.forEach(function (s, i) {
        var label = n + ' set ' + (i + 1);
        var lb = numInput(s.w, false, label + ' pounds', function (v) { s.w = v; }), reps = numInput(s[u], true, label + (u === 's' ? ' seconds' : ' reps'), function (v) { s[u] = v; });
        lb.placeholder = 'lb'; reps.placeholder = u === 's' ? 'sec' : 'reps';
        box.append(el('div', { className: 'set' }, el('span', { className: 'n', textContent: i + 1 }), el('span'), el('label', { className: 'num' }, lb), el('label', { className: 'num' }, reps),
          button('icon', '×', function () { it.sets.splice(i, 1); if (!it.sets.length) w.items.splice(at, 1); redraw(); }, 'Remove ' + label)));
      });
      main.append(box);
    });
    main.append(el('div', { className: 'row' }, button('btn', 'Add exercise', function () {
      pickExercise('Add exercise', function (x) { w.items.push(newItem(x, 1)); redraw(); main.lastChild.scrollIntoView({ block: 'end' }); });
    })));
  }

  /* Backup: files in and out */
  var LASTFILE = 'workoutLastFile';
  function drawBackup() {
    var last = null, msg = el('p', { className: 'msg', role: 'alert' });
    try { last = localStorage.getItem(LASTFILE); } catch (e) { /* just not shown */ }
    var file = el('input', { type: 'file', hidden: true });
    file.onchange = function () {
      var f = file.files[0]; file.value = ''; msg.textContent = '';
      if (f) f.text().then(readFile).catch(function (e) { msg.textContent = e.message || 'That file couldn’t be read.'; });
    };
    function pick(accept) { return function () { file.accept = accept; file.click(); }; }
    function send(name, type, text, after) {
      msg.textContent = '';
      saveFile(name, type, text).then(function (ok) { if (ok && after) after(); }, function () { msg.textContent = 'The file couldn’t be saved. Try again.'; });
    }
    main.append(topBar('Backup', function () { show('home'); }),
      el('button', { type: 'button', id: 'sheet', className: 'btn wide' + (conf ? '' : ' main'), textContent: sheetText(), onclick: sheetMenu }),
      button('btn wide', 'Save backup file' + (last ? ' · last ' + dayText({ local: last }) : ''), function () {
        send('workouts-backup-' + localTime(Date.now()).slice(0, 10) + '.json', 'application/json', backupText(), function () {
          try { localStorage.setItem(LASTFILE, localTime(Date.now())); } catch (e) { /* just not shown */ }
          if (view.name === 'backup') render();
        });
      }),
      button('btn wide', 'Restore from backup file', pick('.json,application/json')),
      button('btn wide', 'Import from Strong', pick('.csv,text/csv,text/plain')),
      button('btn wide', 'Export CSV for Five Pillars', function () { send('strong_workouts.csv', 'text/csv', csvText()); }), msg, file);
  }
  // Phones get the share sheet (Save to Files, AirDrop); computers get a download. Resolves false if cancelled.
  function saveFile(name, type, text) {
    var f = new File([text], name, { type: type });
    function download() {
      var a = el('a', { href: URL.createObjectURL(f), download: name });
      document.body.append(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 60e3);
      return true;
    }
    if (matchMedia('(pointer: coarse)').matches && navigator.canShare && navigator.canShare({ files: [f] })) {
      return navigator.share({ files: [f] }).then(function () { return true; }, function (e) { if (e.name === 'AbortError') return false; return download(); });
    }
    return Promise.resolve(download());
  }
  function readFile(text) {
    text = text.replace(/^\uFEFF/, '');
    if (/^\s*\{/.test(text)) restore(readBackup(text)); else importStrong(text);
  }
  function apply(ops, message) {
    return bulk(ops).then(function (ok) {
      if (!ok) { choose('That couldn’t be stored on this device. Nothing was changed.', [['OK', null]]); return; }
      return load().then(function () { show('home'); toast(message); sync(0); });
    });
  }

  /* Strong's spreadsheet format, in and out */
  function parseCsv(text) {
    var rows = [], row = [], f = '', quoted = false;
    for (var i = 0; i < text.length; i++) {
      var c = text[i];
      if (quoted) { if (c !== '"') f += c; else if (text[i + 1] === '"') { f += '"'; i++; } else quoted = false; }
      else if (c === '"') quoted = true;
      else if (c === ',') { row.push(f); f = ''; }
      else if (c === '\n' || c === '\r') { if (c === '\r' && text[i + 1] === '\n') i++; row.push(f); rows.push(row); row = []; f = ''; }
      else f += c;
    }
    if (f || row.length) { row.push(f); rows.push(row); }
    var head = (rows.shift() || []).map(clean);
    return rows.filter(function (r) { return r.some(Boolean); }).map(function (r) {
      var o = {}; head.forEach(function (h, i) { o[h] = r[i] || ''; }); return o;
    });
  }
  function minutes(text) {
    function part(u) { var m = String(text).match(new RegExp('(\\d+)\\s*' + u)); return m ? +m[1] : 0; }
    return part('h') * 60 + part('m') || (part('s') ? 1 : 0);
  }
  function readStrong(text) {
    var rows = parseCsv(text), first = rows[0] || {}, by = new Map(), added = new Map(), bad = 0;
    if (['Date', 'Workout Name', 'Duration', 'Exercise Name', 'Set Order', 'Weight', 'Reps'].some(function (c) { return !(c in first); })) {
      throw new Error('This isn’t a Strong export. In Strong, use Settings → Export Workouts.');
    }
    if (rows.some(function (r) { return /kg/i.test(r['Weight Unit'] || ''); })) throw new Error('This export is in kilograms. Switch Strong to pounds and export again.');
    function exercise(name, kind) {
      var x = findExercise(name) || added.get(key(name));
      if (!x) { x = { id: uid(), name: clean(name), kind: kind }; added.set(key(name), x); }
      return x;
    }
    rows.forEach(function (r) {
      var order = clean(r['Set Order']), type = /^[A-Z]$/i.test(order) ? order.toUpperCase() : null;
      if (!type && !/^\d+$/.test(order)) return;                  // rest timers and note rows
      var start = fromLocal(r.Date), reps = parseNum(r.Reps), secs = parseNum(r.Seconds), lb = parseNum(r.Weight);
      if (start == null || !clean(r['Exercise Name'])) { bad++; return; }
      var local = localTime(start), id = 'strong-' + local.replace(/\D/g, ''), w = by.get(id);
      if (!w) {
        w = { id: id, v: V, status: 'done', start: start, end: start + minutes(r.Duration) * 60e3, local: local, name: clean(r['Workout Name']) || 'Workout', note: '', routine: null, items: [], updated: start };
        by.set(id, w);
      }
      if (!w.note) w.note = clean(r['Workout Notes']);
      var kind = secs && !reps ? 'time' : 'reps', x = exercise(r['Exercise Name'], kind), it = w.items[w.items.length - 1];
      if (!it || it.ex !== x.id || it.kind !== kind) { it = newItem(x, 0); it.kind = kind; w.items.push(it); }
      if (!it.note) it.note = clean(r.Notes);
      var s = { id: uid(), w: lb || null, r: kind === 'reps' ? reps || 0 : null, s: kind === 'time' ? secs : null, done: true, at: null };
      if (type) s.type = type;
      if (parseNum(r.Distance)) s.dist = parseNum(r.Distance);
      if (parseNum(r.RPE)) s.rpe = parseNum(r.RPE);
      it.sets.push(s);
    });
    return { list: Array.from(by.values()), added: Array.from(added.values()), bad: bad };
  }
  function importStrong(text) {
    var res = readStrong(text), here = 0, removed = 0, both = 0;
    var fresh = res.list.filter(function (w) {
      if (gone.some(function (g) { return g.id === w.id; })) { removed++; return false; }
      // Same workout already imported, or this app's own CSV coming back in.
      if (done.some(function (d) { return d.id === w.id || (d.local || localTime(d.start)) === w.local; })) { here++; return false; }
      // Logged in both apps at once: keep the one made here.
      if (done.some(function (d) { return d.id.indexOf('strong-') !== 0 && d.start < w.end && w.start < d.end; })) { both++; return false; }
      return true;
    }).sort(function (a, b) { return a.start - b.start; });
    var skip = [here && here + ' already here', both && both + ' also logged in this app', removed && removed + ' you deleted here', res.bad && plural(res.bad, 'row') + ' unreadable'].filter(Boolean).join(', ');
    skip = skip ? ' Skipping ' + skip + '.' : '';
    if (!fresh.length) { choose('Nothing new to import.' + skip, [['OK', null]]); return; }
    var used = new Set(); fresh.forEach(function (w) { w.items.forEach(function (it) { used.add(it.ex); }); });
    function day(w) { return new Date(w.start).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); }
    var from = day(fresh[0]), to = day(fresh[fresh.length - 1]);
    choose(plural(fresh.length, 'new workout') + ', ' + from + (to === from ? '' : ' to ' + to) + '.' + skip, [
      ['Import ' + plural(fresh.length, 'workout'), function () {
        apply(res.added.filter(function (x) { return used.has(x.id); }).map(function (x) { return ['put', 'exercises', x]; })
          .concat(fresh.map(function (w) { return ['put', 'workouts', w]; })), 'Imported ' + plural(fresh.length, 'workout'));
      }, 'main'], ['Cancel', null]]);
  }
  function csvText() {
    function cell(x) { x = x == null ? '' : String(x); return /[",\r\n]/.test(x) ? '"' + x.replace(/"/g, '""') + '"' : x; }
    var out = [['Date', 'Workout Name', 'Duration', 'Exercise Name', 'Set Order', 'Weight', 'Reps', 'Distance', 'Seconds', 'Notes', 'Workout Notes', 'RPE']];
    done.forEach(function (w) {
      var m = Math.round((w.end - w.start) / 60e3), h = Math.floor(m / 60);
      if (!m && w.end > w.start) m = 1;
      var dur = [h && h + 'h', m % 60 && m % 60 + 'm'].filter(Boolean).join(' ');
      w.items.forEach(function (it) {
        var n = 0;
        it.sets.forEach(function (s, i) {
          out.push([w.local || localTime(w.start), w.name, dur, exName(it.ex), s.type || ++n, s.w || 0, s.r || 0, s.dist || 0, s.s || 0, i ? '' : it.note, w.note, s.rpe]);
        });
      });
    });
    return out.map(function (r) { return r.map(cell).join(','); }).join('\n') + '\n';
  }

  /* The app's own full backup. A workout in progress isn't included. */
  function backupText() {
    return JSON.stringify({ app: 'workouts', format: V, made: localTime(Date.now()), exercises: Array.from(exercises.values()), routines: routines, workouts: done.concat(gone) });
  }
  function str(x) { return typeof x === 'string' && !!x; }
  function num(x) { return x == null || (typeof x === 'number' && isFinite(x)); }
  function okKind(x) { return x.kind === 'reps' || x.kind === 'time'; }
  function okItems(items, ids, ok) { return Array.isArray(items) && items.every(function (it) { return it && ids.has(it.ex) && okKind(it) && ok(it); }); }
  function okExercise(x) { return !!x && str(x.id) && str(x.name) && okKind(x); }
  function okRoutine(r, ids) {
    return !!r && str(r.id) && typeof r.name === 'string' && num(r.order) && okItems(r.items, ids, function (it) { return str(it.id) && it.n > 0 && it.n <= 100 && num(it.w) && num(it.r) && num(it.s); });
  }
  function okWorkout(w, ids) {
    return !!w && str(w.id) && (w.status === 'deleted' || (w.status === 'done' && str(w.name) && w.start > 0 && w.end >= w.start &&
      okItems(w.items, ids, function (it) { return Array.isArray(it.sets) && it.sets.every(function (s) { return s && num(s.w) && num(s.r) && num(s.s); }); })));
  }
  function readBackup(text) {
    var b, no = new Error('This isn’t a backup from this app, or the file is damaged. Nothing was changed.');
    try { b = JSON.parse(text); } catch (e) { throw no; }
    if (b.app !== 'workouts') throw no;
    if (b.format > V) throw new Error('This backup is from a newer version of the app. Reopen the app with signal to update it, then try again.');
    var ids = new Set(), all = function (a, ok) { return Array.isArray(a) && a.every(ok); };
    var fine = all(b.exercises, function (x) { return okExercise(x) && ids.add(x.id); }) &&
      all(b.routines, function (r) { return okRoutine(r, ids); }) && all(b.workouts, function (w) { return okWorkout(w, ids); });
    if (!fine) throw no;
    return b;
  }
  // sheet: b came from the Google Sheet, where newer copies count as missing here and dates are kept as they are.
  function restore(b, sheet) {
    var mark = sheet ? function (rec) { return rec; } : stamp;
    function has(list, rec) { return list.some(function (x) { return x.id === rec.id && !(sheet && (rec.updated || 0) > (x.updated || 0)); }); }
    if (active) { choose('Finish or discard ' + active.name + ' before restoring', [['OK', null]]); return; }
    var theirs = b.workouts.filter(function (w) { return w.status === 'done'; }), plans = b.routines.filter(function (r) { return !r.deleted; });
    var missing = theirs.filter(function (w) { return !has(done, w); });
    var missingPlans = plans.filter(function (r) { return !has(saved(), r); });
    var extra = done.filter(function (d) { return !theirs.some(function (w) { return w.id === d.id; }); });
    var extraPlans = saved().filter(function (r) { return !plans.some(function (x) { return x.id === r.id; }); });
    function count(ws, rs) { return [ws.length && plural(ws.length, 'workout'), rs.length && plural(rs.length, 'saved workout')].filter(Boolean).join(' and ') || 'nothing'; }

    function add() {
      // The same exercise may have been created separately on this device; keep one.
      var ops = [], same = {};
      b.exercises.forEach(function (x) {
        var mine = exercises.get(x.id) || findExercise(x.name);
        same[x.id] = mine ? mine.id : x.id;
        if (!mine) ops.push(['put', 'exercises', x]);
      });
      var order = nextOrder();
      missing.concat(missingPlans).forEach(function (rec) {
        rec = copy(rec); rec.items.forEach(function (it) { it.ex = same[it.ex]; });
        if (rec.status) ops.push(['put', 'workouts', stamp(rec)]); else { var mine = saved().find(function (x) { return x.id === rec.id; }); rec.order = mine ? mine.order : order++; ops.push(['put', 'routines', stamp(rec)]); }
      });
      apply(ops, 'Added ' + count(missing, missingPlans));
    }
    function replace() {
      var ops = [];
      exercises.forEach(function (x) { if (!b.exercises.some(function (y) { return y.id === x.id; })) ops.push(['delete', 'exercises', x.id]); });
      extra.forEach(function (w) { ops.push(['put', 'workouts', stamp({ id: w.id, v: V, status: 'deleted', updated: w.updated })]); });
      routines.forEach(function (r) { if (!b.routines.some(function (x) { return x.id === r.id; })) ops.push(['put', 'routines', stamp({ id: r.id, v: V, name: r.name, order: r.order, items: [], deleted: true, updated: r.updated })]); });
      b.exercises.forEach(function (x) { ops.push(['put', 'exercises', mark(x)]); });
      b.routines.forEach(function (r) { ops.push(['put', 'routines', mark(r)]); });
      b.workouts.forEach(function (w) { ops.push(['put', 'workouts', mark(w)]); });
      apply(ops, 'Restored ' + count(theirs, plans));
    }
    var title = (sheet ? 'Google Sheet' : 'Backup from ' + dayText({ local: b.made, start: Date.now() }, true)) + ': ' + count(theirs, plans);
    if (!done.length && !saved().length) { choose(title, [['Restore', replace, 'main'], ['Cancel', null]]); return; }
    choose(title, [
      (missing.length || missingPlans.length) && [(sheet ? 'Add what’s missing or newer: ' : 'Add what’s missing: ') + count(missing, missingPlans), add, 'main'],
      ['Replace everything here', function () {
        choose('Replace everything with this backup? ' + (extra.length || extraPlans.length ? 'This removes ' + count(extra, extraPlans) + ' not in it, and undoes' : 'This undoes') + ' any edits made since.', [['Replace everything', replace, 'danger'], ['Cancel', null, 'main']]);
      }, 'danger'],
      ['Cancel', null]]);
  }

  /* ---------- Google Sheet backup ----------
     conf {url, key, ok, fail, err, refused}   ok: last success; fail: when the current run of failures began
     sent {record id: its "updated"}  what the Sheet has. Anything that differs is waiting to be sent. */
  var CONF = 'workoutSheet', SENT = 'workoutSent', conf = recall(CONF), sent = recall(SENT) || {};
  var sending = false, checking = false, syncTimer = null, tries = 0;
  function recall(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  function remember() {
    try {
      if (conf) { localStorage.setItem(CONF, JSON.stringify(conf)); localStorage.setItem(SENT, JSON.stringify(sent)); }
      else { localStorage.removeItem(CONF); localStorage.removeItem(SENT); }
    } catch (e) { /* worst case, everything is sent again */ }
  }
  function waiting() {
    var out = [];
    function look(store, list) { list.forEach(function (r) { if (sent[r.id] !== (r.updated || 0)) out.push([store, r]); }); }
    look('exercises', Array.from(exercises.values())); look('routines', routines); look('workouts', done.concat(gone));
    return out;
  }
  // Sent as plain text because Google's scripts can't answer the check browsers make before sending JSON.
  function call(c, body) {
    var stop = new AbortController(), timer = setTimeout(function () { stop.abort(); }, 90e3);
    return fetch(c.url, { method: 'POST', body: JSON.stringify(Object.assign({ key: c.key }, body)), signal: stop.signal })
      .then(function (r) { return r.json(); })
      .catch(function () { throw new Error(navigator.onLine === false ? 'No signal. Try again when you’re online.' : 'The Google Sheet didn’t answer. Check your signal. If this keeps happening, check that the script is deployed with access set to Anyone.'); })
      .then(function (a) {
        if (a && a.ok) return a;
        var e = new Error(a && a.error === 'key' ? 'The Google Sheet didn’t accept this setup link. Copy it again from the Sheet’s Setup tab.' : 'The Google Sheet’s script had a problem' + (a && a.detail ? ': ' + a.detail : '.'));
        e.broken = true; e.refused = !!a && a.error === 'key'; throw e;
      }).finally(function () { clearTimeout(timer); });
  }
  function sync(delay) { if (conf) { clearTimeout(syncTimer); syncTimer = setTimeout(send, delay); } }
  function send() {
    clearTimeout(syncTimer); syncTimer = null;
    if (!conf || sending || checking) return;      // whichever is running sends the rest when it ends
    var c = conf, all = waiting(), batch = all.slice(0, 40).map(function (x) { return [x[0], copy(x[1])]; });
    if (!batch.length) { showSheet(); return; }
    sending = true; showSheet();
    call(c, { op: 'save', records: batch, more: all.length > batch.length }).then(function () {
      if (conf !== c) return;
      batch.forEach(function (x) { sent[x[1].id] = x[1].updated || 0; });
      tries = 0; c.ok = Date.now(); c.fail = c.err = null; c.refused = false; remember(); sync(0);
    }, function (e) {
      if (conf !== c) return;
      c.fail = c.fail || Date.now(); c.err = e.broken ? e.message : null; c.refused = !!e.refused; remember();
      sync(Math.min(30e3 * Math.pow(2, tries++), 15 * 60e3));
    }).then(function () { sending = false; showSheet(); if (conf && conf !== c) sync(0); });
  }
  // Only speak up on the Start screen when waiting won't fix it, or hasn't for two days.
  function sheetTrouble() { return !!conf && !!conf.fail && (conf.refused || Date.now() - conf.fail > 2 * 864e5); }
  function sheetText() {
    if (checking) return 'Google Sheet · checking…';
    if (!conf) return 'Set up Google Sheet backup';
    if (sending) return 'Google Sheet · sending…';
    if (conf.err) return 'Google Sheet · needs attention';
    var n = waiting().length;
    return 'Google Sheet · ' + (n ? plural(n, 'change') + ' waiting' : conf.ok ? 'saved ' + dayText({ local: localTime(conf.ok) }, true) : 'connected');
  }
  function showSheet() {
    if ($('sheet')) $('sheet').textContent = sheetText();
    if ($('sheetWarn')) $('sheetWarn').hidden = !sheetTrouble();
  }
  function sheetMenu() {
    if (checking) return;
    if (!conf) { askLink(); return; }
    choose(conf.err || 'Google Sheet backup', [
      ['Back up now', function () { check(conf, function () { toast('Checking finished. Sending anything missing.'); }); }, 'main'],
      ['Restore from Google Sheet', function () { check(conf, function (b) { restore(b, true); }); }],
      ['Use a different setup link', askLink],
      ['Stop backing up', function () {
        choose('Stop backing up? The Sheet and this device both keep what they have.', [['Stop backing up', function () { conf = null; sent = {}; remember(); render(); }, 'danger'], ['Cancel', null]]);
      }, 'danger']
    ]);
  }
  function askLink() {
    ask('Paste the setup link from the Sheet’s Setup tab', '', 'Connect', function (text) {
      var m = text.match(/(https:\/\/script\.google\.com\/(?:a\/(?:macros\/)?[\w.-]+\/)?macros\/s\/[\w-]+\/exec)#(\w{20,})/);
      if (!m) return /\/dev\b/.test(text) ? 'That’s the test address. Use the web app URL that ends in /exec.' : 'That isn’t the whole setup link. It has /exec# in the middle.';
      check({ url: m[1], key: m[2] }, function (b) {
        // Offer a restore if the Sheet has something this device doesn't, apart from what was deleted here.
        var lost = b.workouts.some(function (w) { return w.status === 'done' && !done.concat(gone).some(function (d) { return d.id === w.id && (w.updated || 0) <= (d.updated || 0); }); }) ||
          b.routines.some(function (r) { return !r.deleted && !routines.some(function (x) { return x.id === r.id; }); });
        if (lost) restore(b, true); else toast('Connected to your Google Sheet');
      });
    });
  }
  // Reads the whole Sheet, notes what it has, then sends whatever it lacks.
  function check(c, then) {
    if (checking) return;
    checking = true; showSheet();
    call(c, { op: 'load' }).then(function (a) {
      var b = tidy(a);
      if (c !== conf) conf = c;
      sent = {};
      b.exercises.concat(b.routines, b.workouts).forEach(function (r) { sent[r.id] = r.updated || 0; });
      conf.ok = Date.now(); conf.fail = conf.err = null; conf.refused = false; tries = 0; remember();
      checking = false; if (view.name === 'backup') render();
      if (b.bad) choose(plural(b.bad, 'row') + ' in the Sheet can’t be read, probably from being edited there. Skipping ' + (b.bad === 1 ? 'it' : 'them') + '.', [['OK', function () { then(b); }]]); else then(b);
      sync(0);
    }).catch(function (e) {
      checking = false; showSheet(); sync(30e3);
      choose(e.message, [['Try again', function () { check(c, then); }, 'main'], ['Cancel', null]]);
    });
  }
  /* Turns the Sheet's records into a normal backup. Two exercises with the same name (the app was
     used on a new phone before restoring) become one, and anything unreadable is left out. */
  function tidy(a) {
    var names = new Map(), same = {}, ids = new Set(), bad = a.bad || 0;
    function keep(list, ok) { return (list || []).filter(function (x) { var fine = false; try { fine = ok(x); } catch (e) { /* not fine */ } if (!fine) bad++; return fine; }); }
    var list = [];
    keep(a.exercises, okExercise).forEach(function (x) {
      var first = names.get(key(x.name)); same[x.id] = first || x.id;
      if (!first) { names.set(key(x.name), x.id); ids.add(x.id); list.push(x); }
    });
    function link(rec) {
      (rec.items || []).forEach(function (it) {
        it.ex = same[it.ex] || it.ex;
        if (!ids.has(it.ex)) {
          var name = clean(it.name) || 'Exercise', first = names.get(key(name));
          if (first) it.ex = first; else { ids.add(it.ex); names.set(key(name), it.ex); list.push({ id: it.ex, name: name, kind: it.kind }); }
        }
      });
      return true;
    }
    var workouts = keep(a.workouts, function (w) { return link(w) && okWorkout(w, ids); });
    var plans = keep(a.routines, function (r) { return link(r) && okRoutine(r, ids); });
    if (workouts.concat(plans).some(function (r) { return r.v > V; })) throw new Error('The Sheet was written by a newer version of the app. Reopen the app with signal to update it, then try again.');
    return { made: localTime(Date.now()), exercises: list, routines: plans, workouts: workouts, bad: bad };
  }
  window.addEventListener('online', function () { sync(0); });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' || syncTimer) send();
  });

  /* ---------- Start up ---------- */
  function open() {
    return load().then(function () {
      show(active ? 'workout' : 'home');
      // After a mid-workout refresh, go back to the next set to do.
      var next = active && active.items.some(function (it) { return it.sets.some(function (s) { return s.done; }); }) && main.querySelector('.set:not(.done):not(.cols)');
      if (next) next.scrollIntoView({ block: 'center' });
      sync(0);
    });
  }
  try { pending = JSON.parse(localStorage.getItem(PENDING)) || []; } catch (e) { /* nothing waiting */ }
  queue = queue.then(flush);
  queue.then(open).catch(function () { warn('This browser is blocking storage, so workouts can’t be saved here. Turn off Private Browsing and reopen.'); });

  // If this workout was changed in another window, pick up the newer copy.
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState !== 'visible') return;
    var d = readDraft();
    if ((d && (!active || d.id !== active.id || d.updated > active.updated)) || (!d && active)) {
      document.querySelectorAll('dialog').forEach(function (x) { x.close(); });
      queue.then(open).catch(function () { /* keep what is on screen */ });
    }
  });
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () { /* optional */ });
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(function () { /* works online without it */ });
})();
