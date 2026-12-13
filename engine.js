// ─────────────────────────────────────────────────────────────
//  engine.js — the cricket scoring model, shared by the scorer
//  app and the overlay. A match is a setup plus a list of
//  actions; replaying the actions gives the current state, so
//  "undo" is just dropping the last action.
//
//  Actions:
//    { t:'open', striker, nonStriker, bowler? }   openers (2nd innings starts with this too)
//    { t:'bowler', name, mid? }                    bowler for the new over (mid = mid-over change)
//    { t:'ball', runs, extra?, wicket?, next? }    a delivery
//         extra:  'wd' | 'nb' | 'b' | 'lb'
//         wicket: { type, fielder?, out?: 'striker'|'nonStriker', fielder2?, direct? }
//                 run out: fielder threw it, fielder2 broke the stumps ("run out (Jones/Smith)"); direct = a direct hit
//         next:   id of the incoming batter after a wicket
//         bdy:    true if the runs went to the boundary (absent = old behaviour: 4 or 6 off the bat is one)
//         ran:    runs the batters actually ran, when it differs (boundary overthrows: ran 2 + 4 = 6, not a SIX)
//         short:  runs called one short (Law 18.5): not scored, but the batters still crossed for them
//         onStrike: 'new' | 'other' after a wicket – which batter faces next (e.g. after a run out)
//    { t:'pen', runs: 5, side: 'bat'|'field', why? }  penalty runs (Law 41): to the batting side now, or to the
//                                                     fielding side's innings (now, or when it bats)
//    { t:'keeper', name }                          the fielding side's wicketkeeper from now on (keepers change;
//                                                  earlier balls keep theirs). A ball can carry kp: name to set it first.
//    { t:'out', type, who: 'striker'|'nonStriker', next? }  out without a delivery: timed out, retired out,
//                                                     run out backing up before the ball, obstructing
//    { t:'swap' }                                  change strike
//    { t:'retire', who, next? }                    retired not out
//    { t:'end' }                                   end the innings early
//    { t:'rename', team, from, to, id?, inn? }      fix a player's name (id = batter id in innings inn, default current)
//    { t:'rename', list:[{team, from, to, id?, inn?}, …] }   several at once (one Undo)
//    { t:'load', state }                           take over mid-match from a published snapshot (e.g. PlayHQ)
// ─────────────────────────────────────────────────────────────
(function () {
  const other = k => (k === 'home' ? 'away' : 'home');
  const oversStr = b => `${Math.floor(b / 6)}.${b % 6}`;
  // Overs as cricket writes them: 36.4 is 36 overs and 4 balls (220 balls), not 36.4 × 6. A reduced
  // innings arrives from PlayHQ like this, and multiplying by 6 put 212.3999… balls on the stream.
  const oversToBalls = o => { o = +o || 0; const w = Math.floor(o + 1e-9); return w * 6 + Math.round((o - w) * 10); };
  const surname = n => String(n).trim().split(/\s+/).slice(-1)[0].toUpperCase();
  const shortName = n => { const p = String(n).trim().split(/\s+/); return p.length > 1 ? `${p[0][0]}. ${p.slice(1).join(' ')}` : String(n); };
  const ordinal = n => n + (['th', 'st', 'nd', 'rd'][(n % 100 > 10 && n % 100 < 14) ? 0 : n % 10] || 'th');
  // Firebase can hand arrays back as objects (or with gaps) — normalise.
  const list = v => Array.isArray(v) ? v.filter(x => x != null)
    : v && typeof v === 'object' ? Object.keys(v).sort((a, b) => a - b).map(k => v[k]).filter(x => x != null) : [];
  const BOWLER_WICKETS = ['bowled', 'caught', 'lbw', 'stumped', 'hit wicket'];
  // Which dismissals the Laws allow off which delivery. Off a wide: stumped, hit wicket, run out, obstructing.
  // Off a no-ball, or a free hit: only those the batter can't avoid by the ball being illegal.
  const WICKET_TYPES = ['bowled', 'caught', 'lbw', 'run out', 'stumped', 'hit wicket', 'obstructing the field', 'hit the ball twice'];
  function wicketsFor(extra, freeHit) {
    if (extra === 'wd') return ['stumped', 'hit wicket', 'run out', 'obstructing the field'];
    if (extra === 'nb' || freeHit) return ['run out', 'obstructing the field', 'hit the ball twice'];
    return WICKET_TYPES;
  }

  /* Partnerships: one entry per pair, built ball by ball.
     { a, b: batter ids (a came in first), ra, rb: runs off each one's bat,
       runs: partnership total (with extras), balls: legal balls, done: broken } */
  function addPship(inn, striker, non, credited, total, legal, out) {
    if (!Array.isArray(inn.pships)) inn.pships = list(inn.pships);
    let p = inn.pships[inn.pships.length - 1];
    const same = p && !p.done && ((p.a === striker && p.b === non) || (p.a === non && p.b === striker));
    if (!same) {
      if (p) p.done = true;
      const ord = id => { const i = (inn.order || []).indexOf(id); return i < 0 ? 999 : i; };
      const [a, b] = non >= 0 && ord(non) < ord(striker) ? [non, striker] : [striker, non];
      p = { a, b, ra: 0, rb: 0, runs: 0, balls: 0, done: false }; inn.pships.push(p);
    }
    if (striker === p.a) p.ra += credited; else if (striker === p.b) p.rb += credited;
    p.runs += total; if (legal) p.balls++;
    if (out) p.done = true;
  }

  class Match {
    constructor(cfg) { this.cfg = cfg; this.reset(); }
    reset() { this.innings = [this.newInnings(this.cfg.battingFirst || 'home')]; this.current = 0; this.status = 'live'; this.result = ''; this.winner = null; }
    newInnings(batKey) {
      const batters = list(this.cfg.teams[batKey].players).map((name, i) => ({ id: i, name, runs: 0, balls: 0, fours: 0, sixes: 0, status: 'yet', how: '', bow: '' }));
      return { bat: batKey, bowl: other(batKey), runs: 0, wkts: 0, legal: 0, extras: { wd: 0, nb: 0, b: 0, lb: 0, pen: 0 }, batters, order: [], bowlers: [],
        striker: -1, nonStriker: -1, bowler: -1, bowlHist: [], thisOver: [], needBowler: true, overStartRuns: 0,
        worm: [{ b: 0, r: 0 }], fow: [], pships: [], log: [], complete: false, ...this.startKeeper(other(batKey)) };
    }
    // The keeper the fielding side named at setup, if it named one. There's deliberately no default: a wrong keeper
    // is worse than none, and the scorer can set or change it during the game (t:'keeper').
    startKeeper(fieldKey) {
      const t = this.cfg.teams[fieldKey] || {}, name = t.keeper != null ? list(t.players)[+t.keeper] : '';
      return { keeper: name || '', keepers: name ? [name] : [] };
    }
    setKeeper(name) {
      const inn = this.inn; name = String(name || '');
      inn.keeper = name; if (!Array.isArray(inn.keepers)) inn.keepers = list(inn.keepers);
      if (name && !inn.keepers.includes(name)) inn.keepers.push(name);
    }
    get inn() { return this.innings[this.current]; }
    get target() { return this.innings[0].runs + 1; }
    get overs() { return +(this.cfg.match && this.cfg.match.oversPerInnings) || 20; }
    get maxBalls() { return oversToBalls(this.overs); }   // use this, never overs * 6 (see oversToBalls)
    get needOpeners() { return this.status === 'break' || (this.status === 'live' && this.inn.striker < 0); }
    get needBowler() { return this.status === 'live' && !this.needOpeners && this.inn.needBowler; }
    team(k) { return this.cfg.teams[k]; }
    maxWkts(inn = this.inn) { return Math.max(1, inn.batters.length - 1); }
    available(inn = this.inn) { return [...inn.batters.filter(b => b.status === 'yet'), ...inn.batters.filter(b => b.status === 'retired')]; }
    bringIn(slot, id) {
      const inn = this.inn; let b = id != null ? inn.batters[id] : null;
      if (!b || !(b.status === 'yet' || b.status === 'retired')) b = this.available()[0];
      if (!b) { inn[slot] = -1; return; }
      b.status = 'batting'; b.how = ''; b.bow = '';
      if (!inn.order.includes(b.id)) inn.order.push(b.id);
      inn[slot] = b.id;
    }
    setBowler(name, mid) {
      const inn = this.inn; let i = inn.bowlers.findIndex(b => b.name === name);
      if (i < 0) { inn.bowlers.push({ name, balls: 0, maidens: 0, runs: 0, wkts: 0, wd: 0, nb: 0 }); i = inn.bowlers.length - 1; }
      inn.bowler = i;
      if (!mid) { inn.bowlHist.push(name); inn.overStartRuns = inn.bowlers[i].runs; inn.thisOver = []; }
      inn.needBowler = false;
    }
    startSecondInnings() {
      const inn = this.newInnings(other(this.innings[0].bat));
      // Penalty runs given to this side while it fielded in the 1st innings are added to its own innings now.
      if (this.penNext) { inn.extras.pen += this.penNext; inn.runs += this.penNext; inn.worm[0] = { b: 0, r: inn.runs }; this.penNext = 0; }
      this.innings.push(inn); this.current = 1; this.status = 'live';
    }
    endInnings() {
      const inn = this.inn; if (inn.complete) return;
      inn.complete = true;
      if (this.current === 0) this.status = 'break'; else { this.status = 'complete'; this.computeResult(); }
    }

    apply(a) {
      if (!a || this.status === 'complete') return null;
      const inn = this.inn;
      switch (a.t) {
        case 'open':
          if (this.status === 'break') this.startSecondInnings();
          this.bringIn('striker', a.striker); this.bringIn('nonStriker', a.nonStriker);
          if (a.bowler) this.setBowler(a.bowler);
          if (a.keeper) this.setKeeper(a.keeper);
          return null;
        case 'bowler': this.setBowler(a.name, a.mid); return null;
        case 'swap': [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker]; return null;
        case 'retire': {
          const slot = a.who === 'nonStriker' ? 'nonStriker' : 'striker', b = inn.batters[inn[slot]];
          if (b) { b.status = 'retired'; b.how = 'retired not out'; b.bow = ''; }
          this.bringIn(slot, a.next); return null;
        }
        case 'end': this.endInnings(); return null;
        case 'load': this.load(a.state); return null;
        case 'rename': (a.list ? list(a.list) : [a]).forEach(r => this.rename(r)); return null;
        case 'ball': return this.status === 'live' ? this.bowl(a) : null;
        case 'pen': return this.status === 'live' ? this.penalty(a) : null;
        case 'keeper': this.setKeeper(a.name); return null;
        case 'out': return this.status === 'live' ? this.outNoBall(a) : null;
      }
      return null;
    }

    bowl(o) {
      const inn = this.inn, mc = this.cfg.match || {};
      if (inn.bowler < 0 || inn.striker < 0) return null;
      if (o.kp) this.setKeeper(o.kp);   // keeper named as part of this ball (e.g. asked for at a stumping)
      const bw = inn.bowlers[inn.bowler], st = inn.batters[inn.striker];
      // short: runs called one short aren't scored, but the batters still crossed for them (so the ends follow `ran`).
      const short = Math.max(0, +o.short || 0), runs = Math.max(0, (+o.runs || 0) - short), ex = o.extra || null, legal = ex !== 'wd' && ex !== 'nb';
      const pairS = inn.striker, pairN = inn.nonStriker;   // for the partnership
      const wdPen = mc.wideRuns != null ? +mc.wideRuns : 1, nbPen = mc.noBallRuns != null ? +mc.noBallRuns : 1;
      let total, chip;
      if (ex === 'wd') { total = wdPen + runs; inn.extras.wd += total; bw.runs += total; bw.wd++; chip = { t: total === 1 ? 'wd' : `${total}wd`, k: 'extra' }; }
      else if (ex === 'nb') {
        // o.nbx = 'b' | 'lb' when the runs off a no-ball were byes / leg byes (not off the bat)
        total = nbPen + runs; inn.extras.nb += nbPen; st.balls++; bw.nb++;
        if (o.nbx === 'b' || o.nbx === 'lb') { inn.extras[o.nbx] += runs; bw.runs += nbPen; chip = { t: runs ? `nb+${runs}${o.nbx}` : 'nb', k: 'extra' }; }
        else { st.runs += runs; bw.runs += total; chip = { t: runs ? `${runs}nb` : 'nb', k: 'extra' }; }
      }
      else if (ex === 'b' || ex === 'lb') { total = runs; inn.extras[ex] += runs; st.balls++; chip = { t: `${runs}${ex}`, k: 'extra' }; }
      else { total = runs; st.runs += runs; st.balls++; bw.runs += runs; chip = { t: runs === 0 ? '•' : String(runs), k: runs === 0 ? 'dot' : 'run' }; }
      const offBat = !ex || (ex === 'nb' && !o.nbx);
      // A four or six is a hit to the rope off the bat. With bdy given that's explicit (2 run + 4 overthrows = 6 runs,
      // not a SIX); without it (older matches) 4 or 6 off the bat counts, as it always did.
      const hitRope = o.bdy != null ? !!o.bdy && (runs === 4 || runs === 6) && o.ran == null : (runs === 4 || runs === 6);
      const boundary = offBat && hitRope ? runs : null;
      if (boundary === 4) st.fours++; if (boundary === 6) st.sixes++;
      // Off the bat, the chip's colour says FOUR or SIX only for a real boundary (6 from 2 + 4 overthrows is just 6).
      if (!ex && boundary) chip.k = boundary === 4 ? 'four' : 'six';
      if (legal) { inn.legal++; bw.balls++; }
      inn.runs += total;
      // Free hit: the delivery after a no-ball. A wide or another no-ball carries it to the next ball; a legal ball uses it up.
      const wasFreeHit = !!inn.freeHit;
      inn.freeHit = ex === 'nb' || (wasFreeHit && ex === 'wd');

      const w = o.wicket || null;
      const outId = w ? (w.type === 'run out' && w.out === 'nonStriker' ? inn.nonStriker : inn.striker) : -1;
      const ran = o.ran != null ? +o.ran || 0 : (o.bdy ? 0 : ex === 'wd' ? runs : boundary ? 0 : runs) + short;
      if (ran % 2 === 1) [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker];

      let wicket = null, allOut = false, newId = -1;
      if (w) {
        const ob = inn.batters[outId], bs = shortName(bw.name), f = w.fielder ? shortName(w.fielder) : '';
        ob.status = 'out';
        switch (w.type) {
          case 'bowled': ob.how = ''; ob.bow = `b ${bs}`; break;
          case 'caught':
            if (w.fielder && w.fielder === bw.name) { ob.how = ''; ob.bow = `c & b ${bs}`; }
            else { ob.how = f ? `c ${f}` : 'caught'; ob.bow = `b ${bs}`; } break;
          case 'lbw': ob.how = 'lbw'; ob.bow = `b ${bs}`; break;
          case 'stumped': ob.how = f ? `st ${f}` : 'stumped'; ob.bow = `b ${bs}`; break;
          case 'hit wicket': ob.how = 'hit wicket'; ob.bow = `b ${bs}`; break;
          case 'run out': {   // the scorecard way: thrower/whoever broke the stumps, or one name for a direct hit
            const f2 = w.fielder2 && w.fielder2 !== w.fielder ? shortName(w.fielder2) : '';
            ob.how = f ? `run out (${f}${f2 ? '/' + f2 : ''})` : 'run out'; ob.bow = ''; break;
          }
          default: ob.how = w.type; ob.bow = '';
        }
        if (BOWLER_WICKETS.includes(w.type)) bw.wkts++;
        inn.wkts++; inn.fow.push({ w: inn.wkts, r: inn.runs, b: inn.legal, name: ob.name });
        chip = { t: 'W', k: 'wkt' };
        wicket = { type: w.type, batter: { ...ob }, text: [ob.how, ob.bow].filter(Boolean).join(' '), ...(w.direct ? { direct: true } : {}) };
        const slot = inn.striker === outId ? 'striker' : 'nonStriker';
        if (inn.wkts >= this.maxWkts() || this.available().length === 0) allOut = true;
        else { this.bringIn(slot, o.next); newId = inn[slot]; }
      }
      // Ball by ball: over.ball (an extra keeps the next ball's number), who to whom, what happened, score after.
      const lo = legal ? inn.legal - 1 : inn.legal;
      if (!Array.isArray(inn.log)) inn.log = list(inn.log);
      inn.log.push({ o: `${Math.floor(lo / 6)}.${lo % 6 + 1}`, b: bw.name, f: st.name, t: chip.t, k: chip.k, r: total, s: `${inn.runs}-${inn.wkts}`,
        ...(wicket ? { w: `${wicket.batter.name} ${wicket.text}`.trim() } : {}) });
      addPship(inn, pairS, pairN, offBat ? runs : 0, total, legal, !!w);
      inn.thisOver.push(chip);
      inn.worm.push({ b: inn.legal, r: inn.runs });

      const overComplete = legal && inn.legal % 6 === 0;
      if (overComplete) {
        if (bw.runs - inn.overStartRuns === 0) bw.maidens++;
        [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker];
        inn.needBowler = true;
      }
      // The scorer said who faces next after the wicket (after a run out it depends which end it was at).
      if (newId >= 0 && o.onStrike && !allOut) {
        const wantNew = o.onStrike === 'new', newOnStrike = inn.striker === newId;
        if (wantNew !== newOnStrike) [inn.striker, inn.nonStriker] = [inn.nonStriker, inn.striker];
      }
      const inningsComplete = allOut || inn.legal >= this.maxBalls || (this.current === 1 && inn.runs >= this.target);
      if (inningsComplete) this.endInnings();
      const credited = offBat ? runs : 0;
      return { runs: total, extra: ex, boundary, wicket, credited, batter: { ...st }, overComplete, inningsComplete, freeHit: inn.freeHit, wasFreeHit };
    }

    /* Penalty runs (Law 41), usually 5. To the batting side: added to this innings now, as extras. To the fielding
       side: added to that side's own innings – the 1st innings if it batted first (the target goes up), or kept
       until it bats. Not a delivery: nothing changes in the over. */
    penalty(o) {
      const inn = this.inn, n = Math.max(0, +o.runs || 5), lo = inn.legal;
      const note = { o: `${Math.floor(lo / 6)}.${lo % 6}`, b: '', f: '', t: `${n} pen`, k: 'extra', r: 0, pen: n, side: o.side === 'field' ? 'field' : 'bat', why: String(o.why || '') };
      if (o.side === 'field') {
        if (this.current === 1) { const i0 = this.innings[0]; i0.extras.pen = (i0.extras.pen || 0) + n; i0.runs += n; }
        else this.penNext = (this.penNext || 0) + n;
        note.s = `${inn.runs}-${inn.wkts}`; if (!Array.isArray(inn.log)) inn.log = list(inn.log); inn.log.push(note);
        return { runs: 0, extra: 'pen', boundary: null, wicket: null, credited: 0, batter: { ...(inn.batters[inn.striker] || {}) }, overComplete: false, inningsComplete: false, freeHit: inn.freeHit, wasFreeHit: false };
      }
      inn.extras.pen = (inn.extras.pen || 0) + n; inn.runs += n;
      if (!Array.isArray(inn.log)) inn.log = list(inn.log);
      note.r = n; note.s = `${inn.runs}-${inn.wkts}`; inn.log.push(note); inn.worm.push({ b: inn.legal, r: inn.runs });
      const p = inn.pships && inn.pships[inn.pships.length - 1]; if (p && !p.done) p.runs += n;
      const inningsComplete = this.current === 1 && inn.runs >= this.target;
      if (inningsComplete) this.endInnings();
      return { runs: n, extra: 'pen', boundary: null, wicket: null, credited: 0, batter: { ...(inn.batters[inn.striker] || {}) }, overComplete: false, inningsComplete, freeHit: inn.freeHit, wasFreeHit: false };
    }
    /* Out without a delivery: timed out, retired out, run out backing up before the ball was bowled, obstructing.
       A wicket, but no ball in the over and nothing to the bowler. */
    outNoBall(o) {
      const inn = this.inn, slot = o.who === 'nonStriker' ? 'nonStriker' : 'striker', id = inn[slot], ob = inn.batters[id];
      if (!ob || ob.status !== 'batting') return null;
      const type = String(o.type || 'retired out'), lo = inn.legal;
      ob.status = 'out'; ob.how = type === 'run out' && o.fielder ? `run out (${shortName(o.fielder)})` : type; ob.bow = '';
      inn.wkts++; inn.fow.push({ w: inn.wkts, r: inn.runs, b: inn.legal, name: ob.name });
      const wicket = { type, batter: { ...ob }, text: ob.how };
      if (!Array.isArray(inn.log)) inn.log = list(inn.log);
      inn.log.push({ o: `${Math.floor(lo / 6)}.${lo % 6}`, b: '', f: ob.name, t: 'W', k: 'wkt', r: 0, s: `${inn.runs}-${inn.wkts}`, w: `${ob.name} ${ob.how}`.trim(), nb: 1 });
      const p = inn.pships && inn.pships[inn.pships.length - 1]; if (p && !p.done) p.done = true;
      let allOut = false;
      if (inn.wkts >= this.maxWkts() || this.available().length === 0) allOut = true; else this.bringIn(slot, o.next);
      if (allOut) this.endInnings();
      return { runs: 0, extra: null, boundary: null, wicket, credited: 0, batter: { ...ob }, overComplete: false, inningsComplete: allOut, freeHit: inn.freeHit, wasFreeHit: false };
    }

    // Take over mid-match from a published snapshot (e.g. the PlayHQ relay's). The setup's overs can be
    // more than the snapshot's (PlayHQ stuck on 20, game going to 30), so an innings closed on overs reopens.
    load(snap) {
      const f = fromState(this.cfg, JSON.parse(JSON.stringify(snap || {})));
      this.innings = f.innings; this.current = Math.min(f.current, f.innings.length - 1);
      this.status = f.status; this.result = ''; this.winner = null;
      // An empty 2nd innings (opened but nobody batted yet) goes back to the innings break.
      if (this.current === 1 && !this.inn.legal && !this.inn.order.length) { this.innings.pop(); this.current = 0; }
      const inn = this.inn;
      const allOut = inn.wkts >= this.maxWkts(inn) && inn.order.length > 1;
      const chased = this.current === 1 && inn.runs >= this.target;
      const reopen = !allOut && !chased && inn.legal < this.maxBalls;
      if (reopen) {
        inn.complete = false; this.status = 'live';
        const atCrease = inn.batters.filter(b => b.status === 'batting').map(b => b.id);
        if (!atCrease.includes(inn.striker)) inn.striker = atCrease.find(id => id !== inn.nonStriker) ?? -1;
        if (!atCrease.includes(inn.nonStriker)) inn.nonStriker = atCrease.find(id => id !== inn.striker) ?? -1;
        inn.needBowler = inn.bowler < 0 || !!inn.needBowler || (inn.legal > 0 && inn.legal % 6 === 0);
        if (!inn.needBowler) inn.overStartRuns = inn.bowlers[inn.bowler].runs;
      } else { inn.complete = true; inn.freeHit = false; if (this.current === 0) this.status = 'break'; else { this.status = 'complete'; this.computeResult(); } }
    }

    // Fix a player's name mid-match. Batters are matched by id in the current innings (PlayHQ can have
    // two "Fill-in"s), everywhere else by name; dismissal text uses the short form ("b J. Smith").
    rename({ team, id, from, to, inn: at }) {
      to = String(to || '').trim(); if (!to || !from || to === from) return;
      const sf = shortName(from), sto = shortName(to);
      const fix = t => (t && t.includes(sf) ? t.split(sf).join(sto) : t);
      const target = at != null ? +at : this.current;
      this.innings.forEach((inn, n) => {
        if (inn.bat === team) {
          const one = n === target && id != null ? inn.batters[id] : null;
          if (one && one.name === from) { one.name = to; const f = inn.fow.find(x => x.name === from); if (f && one.status === 'out') f.name = to; }
          else if (id == null || n !== target) { inn.batters.forEach(b => { if (b.name === from) b.name = to; }); inn.fow.forEach(f => { if (f.name === from) f.name = to; }); }
        } else {
          inn.bowlers.forEach(b => { if (b.name === from) b.name = to; });
          inn.bowlHist = inn.bowlHist.map(x => (x === from ? to : x));
          inn.batters.forEach(b => { b.how = fix(b.how); b.bow = fix(b.bow); });
        }
      });
    }

    computeResult() {
      const a = this.innings[0], b = this.innings[1], A = this.team(a.bat), B = this.team(b.bat);
      if (b.runs >= this.target) { const w = this.maxWkts(b) - b.wkts; this.winner = b.bat; this.result = `${B.name.toUpperCase()} WIN BY ${w} WICKET${w === 1 ? '' : 'S'}`; }
      else if (b.runs === a.runs) { this.winner = null; this.result = 'MATCH TIED'; }
      else { const r = a.runs - b.runs; this.winner = a.bat; this.result = `${A.name.toUpperCase()} WIN BY ${r} RUN${r === 1 ? '' : 'S'}`; }
    }
  }

  // The toss, for the rotating status in the first innings: "ECB WON THE TOSS, CHOSE TO BAT". match.toss is
  // the sentence the scorer and the PlayHQ relay both write; the team's short code keeps it on one line.
  function tossLine(m) {
    const t = String((m.cfg.match && m.cfg.match.toss) || ''), x = t.match(/^(.*?) won the toss and (?:chose|elected) to (bat|bowl|field)/i);
    if (!x) return t ? [t.toUpperCase()] : [];
    const k = ['home', 'away'].find(k => (m.team(k).name || '').toLowerCase() === x[1].toLowerCase()), who = k ? (m.team(k).short || m.team(k).name) : x[1];
    return [`${who} WON THE TOSS, CHOSE TO ${x[2]}`.toUpperCase()];
  }
  // Lines the score bar status rotates through (first = main status).
  function statusList(m) {
    const inn = m.inn;
    if (m.status === 'complete') return [m.result];
    if (m.status === 'break') return [`TARGET ${m.target}`, 'INNINGS BREAK'];
    const f = inn.fow[inn.fow.length - 1], pr = inn.runs - (f ? f.r : 0), pb = inn.legal - (f ? f.b : 0);
    const extra = inn.legal >= 6 ? [`P'SHIP ${pr} (${pb})`] : [];
    if (m.current === 0) return ['1ST INNINGS', ...tossLine(m), ...(inn.legal >= 6 ? [`RUN RATE ${(inn.runs / (inn.legal / 6)).toFixed(2)}`] : []), ...extra];
    const need = m.target - inn.runs, balls = m.maxBalls - inn.legal;
    return [`NEED ${need} OFF ${balls} BALL${balls === 1 ? '' : 'S'}`, `REQ. RATE ${(need / Math.max(1, balls) * 6).toFixed(2)}`, ...extra];
  }

  function replay(setup, actions) {
    const m = new Match(setup); let ev = null;
    for (const a of list(actions)) ev = m.apply(a);
    return { m, ev };
  }

  // ── The published match state ─────────────────────────────
  // This plain-JSON snapshot is the ONE format the overlay reads.
  // The scorer app produces it from its actions; a PlayHQ webhook
  // receiver will produce the same thing from PlayHQ's data.
  function toState(m) {
    return { v: 1, innings: m.innings, current: m.current, status: m.status, result: m.result, winner: m.winner };
  }
  function fromState(setup, s) {
    const m = Object.create(Match.prototype);
    m.cfg = setup;
    m.current = s.current || 0; m.status = s.status || 'live'; m.result = s.result || ''; m.winner = s.winner || null;
    m.innings = list(s.innings).map(i => ({
      ...i,
      extras: { wd: 0, nb: 0, b: 0, lb: 0, pen: 0, ...(i.extras || {}) },
      batters: list(i.batters).map(b => ({ how: '', bow: '', ...b })),
      bowlers: list(i.bowlers), order: list(i.order), bowlHist: list(i.bowlHist),
      thisOver: list(i.thisOver), worm: list(i.worm).length ? list(i.worm) : [{ b: 0, r: 0 }], fow: list(i.fow), pships: list(i.pships), log: list(i.log),
      keeper: i.keeper || '', keepers: list(i.keepers),
    }));
    if (!m.innings.length) m.innings = [m.newInnings(setup.battingFirst || 'home')];
    return m;
  }
  function normaliseSetup(setup) {
    for (const k of ['home', 'away']) setup.teams[k].players = list(setup.teams[k].players);
    return setup;
  }

  /* Runs and wickets in even blocks of overs: 10s in longer games, 5s in a T20, 2s in short games.
     [{ from, to, runs, wkts, balls, done }] for the blocks this innings has reached. */
  function phaseSize(overs) { return overs > 20 ? 10 : overs > 10 ? 5 : 2; }
  function phases(inn, overs) {
    const size = phaseSize(overs), max = oversToBalls(overs), worm = list(inn.worm), fow = list(inn.fow), out = [];
    const at = b => { let r = 0; for (const p of worm) { if (p.b <= b) r = p.r; else break; } return r; };
    for (let a = 0; a < overs; a += size) {
      const b0 = a * 6, b1 = Math.min(max, (a + size) * 6);
      if (a > 0 && inn.legal <= b0) break;
      const last = inn.legal <= b1, start = a ? at(b0) : 0;
      out.push({ from: a + 1, to: b1 % 6 ? oversStr(b1) : b1 / 6,   // a reduced innings ends its last block at e.g. 36.4
        runs: (last ? inn.runs : at(b1)) - start,
        wkts: fow.filter(f => (a ? f.b > b0 : f.b >= 0) && f.b <= b1).length, balls: Math.min(inn.legal, b1) - b0, done: inn.legal >= b1 || !!inn.complete });
    }
    return out;
  }

  /* Clean anything that came from a channel, a shared link, a backup file or PlayHQ before a page uses it.
     Anyone can publish whatever they like to their own channel and send people its overlay or match-centre
     link, so none of it can be trusted to be what the scorer app would have written:
     - text loses < > " and ` so it can't open a tag or break out of an attribute, wherever a page prints it;
     - colours must be real hex colours (they go into style attributes and SVG);
     - logos must be an image data URL or an https link (they go into img src);
     - very long strings are cut, and the structure is copied without anything odd (functions, __proto__).
     Pages still escape what they print; this is the second lock on the same door. */
  const HEX = /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i;
  const IMG = /^(?:data:image\/(?:png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\s]+|https:\/\/[^\s"'<>`()\\]+)$/i;
  const COLOUR_KEYS = new Set(['primary', 'accent']), URL_KEYS = new Set(['logo', 'logoOriginal']);
  const colour = (v, d = '#1f4fd1') => (typeof v === 'string' && HEX.test(v.trim()) ? v.trim() : d);
  function clean(v, key = '', depth = 0) {
    if (depth > 12) return null;
    if (typeof v === 'string') {
      if (COLOUR_KEYS.has(key)) return colour(v, key === 'accent' ? '#ffffff' : '#1f4fd1');
      if (URL_KEYS.has(key)) return v.length < 600000 && IMG.test(v) ? v : '';
      return v.replace(/[<>"`\u0000-\u001f]/g, '').slice(0, 2000);
    }
    if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
    if (typeof v === 'boolean' || v == null) return v ?? null;
    if (Array.isArray(v)) return v.slice(0, 5000).map(x => clean(x, key, depth + 1));
    if (typeof v === 'object') {
      const o = {};
      for (const k of Object.keys(v)) if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') o[k] = clean(v[k], k, depth + 1);
      return o;
    }
    return null;
  }

  // Captain and keeper marks, as a scorecard prints them: "Smith (c)", "Jones †". team.captain / team.keeper are list positions.
  // Keepers can change during a match, so † goes on everyone who kept: the names from the innings that team fielded in
  // (keepersOf). Matches without that (older ones, PlayHQ relay) fall back to the keeper named at setup.
  const keepersOf = (innings, teamKey) => [...new Set(list(innings).filter(i => i && i.bowl === teamKey).flatMap(i => list(i.keepers)))];
  const roleMarks = (team, id, name, keepers) => {
    const cap = team && team.captain != null && +team.captain === id;
    const kept = keepers && keepers.length ? keepers.includes(name) : team && team.keeper != null && +team.keeper === id;
    return `${cap ? ' (c)' : ''}${kept ? ' †' : ''}`;
  };
  const extrasTotal = x => (+x.wd || 0) + (+x.nb || 0) + (+x.b || 0) + (+x.lb || 0) + (+x.pen || 0);
  const extrasText = x => `wd ${+x.wd || 0}, nb ${+x.nb || 0}, b ${+x.b || 0}, lb ${+x.lb || 0}${+x.pen ? `, pen ${+x.pen}` : ''}`;
  window.CricketEngine = { roleMarks, keepersOf, wicketsFor, WICKET_TYPES, extrasTotal, extrasText, clean, colour, phases, phaseSize, addPship, Match, replay, toState, fromState, normaliseSetup, statusList, other, oversStr, oversToBalls, surname, shortName, ordinal, list };
})();
