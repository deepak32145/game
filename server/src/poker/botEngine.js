import { equityVsRandom, equityVsBettor, features } from './botRead.js';
import { bestHand, compareScores } from './handEval.js';
import { readRange, describeRange, equityAgainst, likelihood, tendencies } from './botRange.js';

// The bot's free brain: a rule-based poker player that runs on the server, with no API calls.
// It reads the same things Claude is given (its cards and the board, draws, equity, position,
// pot odds, each opponent's style this session) and decides with poker rules of thumb, mixing
// its lines with a random roll so it is not predictable.
//
// decide(sit) takes a situation built by bots.js and returns { action, amount, reason }.

const RANKS = '23456789TJQKA';
const rank = (c) => RANKS.indexOf(c[0]);
const clamp = (x, lo, hi) => Math.max(lo, Math.min(hi, x));
const pct = (x) => `${Math.round(x * 100)}%`;

// How bold each style is: shifts the pre-flop thresholds and scales bluffing.
export const STYLES = {
  tight: { shift: 1, bluff: 0.6, label: 'Tight' },
  balanced: { shift: 0, bluff: 1, label: 'Balanced' },
  aggressive: { shift: -1, bluff: 1.35, label: 'Aggressive' },
};

// Bill Chen's quick score for two hole cards: about -1 (7-2) to 20 (A-A).
export function chen(hole) {
  const [a, b] = hole.map(rank).sort((x, y) => y - x);
  const pts = (r) => (r === 12 ? 10 : r === 11 ? 8 : r === 10 ? 7 : r === 9 ? 6 : (r + 2) / 2);
  if (a === b) return Math.max(5, pts(a) * 2);
  let s = pts(a);
  if (hole[0][1] === hole[1][1]) s += 2;
  const gap = a - b - 1;
  s -= gap === 0 ? 0 : gap === 1 ? 1 : gap === 2 ? 2 : gap === 3 ? 4 : 5;
  if (gap <= 1 && a < 10) s += 1;
  // Chen undervalues weak aces and kings in short-handed games; nudge them up.
  if (a === 12) s += 2;
  else if (a === 11) s += 1;
  return Math.ceil(s);
}

// What kind of player an opponent has been this session (needs a few hands to tell).
export function profile(o) {
  if (!o || o.hands < 5) return 'unknown';
  const vpip = o.vpip / o.hands;
  const pfr = o.pfr / o.hands;
  const aggr = o.calls ? o.bets / o.calls : o.bets ? 3 : 0;
  if (aggr >= 2.5 || pfr >= 0.35) return 'maniac';
  if (vpip >= 0.45 && aggr < 1.2) return 'station';
  if (vpip <= 0.2 || (vpip < 0.32 && aggr < 0.6)) return 'nit'; // tight, or tight and passive
  return 'regular';
}

const bet = (amount, reason) => ({ action: 'raise', amount: Math.round(amount), reason });
const call = (reason) => ({ action: 'call', amount: 0, reason });
const check = (reason) => ({ action: 'check', amount: 0, reason });
const fold = (reason) => ({ action: 'fold', amount: 0, reason });

// A fish who calls everything: a calling station by style, or a player we have seen fold rarely
// when bet into (or call most river bets). Against one, bluffs burn money and value bets print.
export function isFish(sit) {
  const o = sit.villainStats || sit.mainOpponent;
  if (profile(o) === 'station') return true;
  const t = tendencies(o);
  return (t.foldToBet != null && t.foldToBet < 0.35) || (t.riverCall != null && t.riverCall >= 0.65);
}

export function decide(sit) {
  const base = STYLES[sit.style] || STYLES.aggressive;
  const m = sit.mood;
  // Moods may make it bolder, but never bluffier against a fish: tilt, a heater or a big stack
  // are no reason to bluff someone who calls everything.
  const bluffMul = m ? (isFish(sit) ? Math.min(1, m.bluffMul) : m.bluffMul) : 1;
  const style = m ? { ...base, bluff: base.bluff * bluffMul, shift: base.shift + m.openShift } : base;
  return sit.street === 'preflop' ? preflop(sit, style) : postflop(sit, style);
}

// How much the mood lowers (tilt, a grudge, a tilting villain) or raises the price needed to call.
const callShift = (sit) => sit.mood?.callShift || 0;

// A raise that commits most of the stack should just be all-in.
function sized(sit, to) {
  const total = Math.round(to);
  if (total >= sit.maxRaiseTo * 0.45) return sit.maxRaiseTo;
  return clamp(total, sit.minRaiseTo, sit.maxRaiseTo);
}

// ---------------- ranges and prices before the flop ----------------

// Share of all starting hands at or above each Chen score (score -> fraction), to turn a range
// width like "top 25%" into the weakest score in that range.
const SCORE_SHARE = [[16, 0.01], [14, 0.02], [12, 0.04], [11, 0.05], [10, 0.07], [9, 0.11], [8, 0.15], [7, 0.27], [6, 0.35], [5, 0.44], [4, 0.58], [3, 0.67], [2, 0.79], [1, 0.88], [0, 0.96], [-1, 1]];
export function scoreForWidth(width) {
  for (const [score, share] of SCORE_SHARE) if (share >= width) return score;
  return -1;
}

// How wide the last raiser's range is: what share of hands they would raise like this.
// Uses how often they have actually raised this session when known; else typical widths.
export function raiserWidth(sit) {
  const hu = sit.players === 2;
  const o = sit.lastRaiser;
  const pfr = o && o.hands >= 6 ? o.pfr / o.hands : null;
  const raises = sit.preRaises;
  let width;
  if (raises === 1) width = pfr != null ? clamp(pfr * (hu ? 1 : 1.3), 0.05, 0.95) : hu ? 0.8 : 0.25;
  else if (raises === 2) width = pfr != null ? clamp(pfr * 0.35, 0.04, 0.45) : hu ? 0.25 : 0.1;
  else width = hu ? 0.08 : 0.04;
  // The size says something too: a small re-raise is wide, a big one is narrow.
  const last = sit.myBet + sit.toCall; // their raise-to
  const before = sit.raiseBefore || sit.bb; // the bet they raised over
  const ratio = last / Math.max(1, before);
  if (ratio <= 2.2) width *= 1.3;
  else if (ratio >= 4) width *= 0.75;
  const p = profile(o);
  if (p === 'maniac') width *= 1.4;
  else if (p === 'nit') width *= 0.6;
  return clamp(width, 0.02, 1);
}

// Chance my two cards beat a range of hands whose Chen score is at least minScore, before the flop.
export function equityVsRange(hole, minScore, opponents = 1, samples = 600) {
  const deck = [];
  for (const r of '23456789TJQKA') for (const s of 'shdc') if (!hole.includes(r + s)) deck.push(r + s);
  let won = 0;
  let n = 0;
  for (let tries = 0; n < samples && tries < samples * 40; tries++) {
    const pool = deck.slice();
    const deal = 5 + opponents * 2;
    for (let k = 0; k < deal; k++) {
      const j = k + Math.floor(Math.random() * (pool.length - k));
      [pool[k], pool[j]] = [pool[j], pool[k]];
    }
    const villain = [pool[5], pool[6]];
    if (chen(villain) < minScore) continue; // not a hand they would raise like this
    n++;
    const board = pool.slice(0, 5);
    const mine = bestHand([...hole, ...board]).score;
    let share = 1;
    let ties = 1;
    for (let o = 0; o < opponents; o++) {
      const cmp = compareScores(mine, bestHand([pool[5 + o * 2], pool[6 + o * 2], ...board]).score);
      if (cmp < 0) { share = 0; break; }
      if (cmp === 0) ties++;
    }
    won += share / ties;
  }
  return n ? won / n : 0;
}

// Is calling this raise profitable? Equity against their range, discounted for playing out of
// position, against the pot odds, helped by implied odds when the stacks behind are deep.
function priceToCall(sit, hole) {
  const width = raiserWidth(sit);
  const eq = equityVsRange(hole, scoreForWidth(width), 1);
  // Playable hands (suited, connected, or with a high card) realise their equity and get paid when
  // they hit; junk offsuit hands realise less, especially out of position, and get no implied odds.
  const [hi, lo] = hole.map((c) => '23456789TJQKA'.indexOf(c[0])).sort((a, b) => b - a);
  const playable = hole[0][1] === hole[1][1] || hi - lo <= 2 || hi >= 10;
  const realise = sit.inPosition ? (playable ? 0.95 : 0.82) : playable ? 0.8 : 0.62;
  const need = sit.toCall / (sit.pot + sit.toCall) - callShift(sit);
  const behind = sit.stack - sit.toCall; // what is left to win later
  const potAfter = sit.pot + sit.toCall;
  const implied = !playable ? 0 : behind >= potAfter * 10 ? 0.06 : behind >= potAfter * 5 ? 0.03 : 0;
  return { eq, real: eq * realise, need: need - implied, width };
}

// ---------------- before the flop ----------------

function preflop(sit, style) {
  const { hole, bb, toCall, roll } = sit;
  const score = chen(hole);
  const suited = hole[0][1] === hole[1][1];
  const hi = Math.max(...hole.map(rank));
  const lo = Math.min(...hole.map(rank));
  const pair = hi === lo;
  const stackBb = sit.stack / bb;
  const facing = sit.myBet + toCall; // the bet to match
  const raises = sit.preRaises; // raises so far this hand (blinds don't count)
  const hu = sit.players === 2;
  const late = ['BTN', 'CO', 'BTN/SB'].includes(sit.pos);
  const raiser = profile(sit.lastRaiser);
  const s = style.shift;
  const name = `${hole.join(' ')} (score ${score})`;
  const looseTable = !hu && (sit.tableVpip ?? 0) >= 0.5; // most players here call too much: no point stealing
  // Hands that make good bluffs: they block big hands or play well when called.
  const bluffCandidate = suited ? hi === 12 || hi - lo <= 2 || hi >= 10 : hi === 12 && lo >= 6;

  // Short-stacked: shove or fold (wider heads-up, where any ace or king is strong).
  if (stackBb <= 15) {
    if (raises === 0) {
      const pushAt = (hu ? 1 : 5) + (stackBb / 15) * 5 - (late || sit.pos === 'SB' ? 1.5 : 0) + s;
      if (score >= pushAt) return bet(sit.maxRaiseTo, `short stack shove with ${name}`);
      return toCall === 0 ? check('short stack, free look') : fold(`short stack, ${name} too weak to shove`);
    }
    const callAt = (hu ? 6 : 9) + (raiser === 'maniac' || raiser === 'station' ? 0 : 1) + s;
    if (score >= callAt) return sit.canRaise ? bet(sit.maxRaiseTo, `short stack, all-in with ${name}`) : call(`short stack call with ${name}`);
    return fold(`short stack, ${name} not good enough against a raise`);
  }

  const fish = isFish(sit);
  // In the big blind after a limp: raise good hands (bigger against a fish), a few bluffs against
  // players who fold, and check the rest for a free flop. Never build a pot out of position with junk.
  if (raises === 0 && toCall === 0) {
    // Against a fish only real value isolates: no loosening from style or mood.
    const isoAt = fish ? 7 + Math.max(0, s - (sit.mood?.openShift || 0)) : (hu ? 8 : 9) + s;
    if (sit.canRaise && (score >= isoAt || (!fish && bluffCandidate && roll <= 15 * style.bluff))) {
      return bet(sized(sit, ((fish ? 4 : 3) + Math.max(0, sit.limpers - 1)) * bb), fish ? `raise the fish's limp for value with ${name}` : `raise the limp with ${name}`);
    }
    return check(`${name}: check the big blind, free flop`);
  }

  // Nobody has raised: open, isolate limpers, or check the big blind.
  if (raises === 0) {
    // Heads-up the button opens most hands; six-handed it depends on position.
    const openAt = (hu ? 2 : { UTG: 8, MP: 7, CO: 6, BTN: 4, SB: 6, BB: 7 }[sit.pos] ?? 7) + s + (sit.limpers ? 1 : 0) + (looseTable ? 2 : 0) + (fish ? 1 : 0);
    if (score >= openAt || (late && !looseTable && !fish && bluffCandidate && roll <= 45 * style.bluff)) {
      const open = looseTable ? 3.5 : hu ? (roll <= 50 ? 2 : 2.5) : roll <= 33 ? 2.2 : roll <= 80 ? 2.5 : 3;
      return bet(sized(sit, (open + sit.limpers) * bb), sit.limpers ? `isolation raise with ${name}` : `open-raise from ${sit.pos} with ${name}`);
    }
    // In the big blind after a limp: raise good hands and some bluffs, check the rest.
    if (toCall === 0) {
      if (sit.canRaise && (score >= 9 + s || (bluffCandidate && roll <= 20 * style.bluff))) return bet(sized(sit, (3 + sit.limpers) * bb), `raise the limp with ${name}`);
      return check(`${name}: check the big blind`);
    }
    if (sit.pos === 'SB' && toCall <= bb / 2 && score >= 4 + s) return call(`complete the small blind with ${name}`);
    return fold(`${name} too weak to open from ${sit.pos}`);
  }

  const share = toCall / sit.stack; // how much of my stack the call is
  // Facing one raise.
  if (raises === 1) {
    const loose = raiser === 'maniac' || raiser === 'station' || hu;
    const valueAt = (hu ? 9 : loose ? 10 : raiser === 'nit' ? 12 : 11) + s;
    // Defend wider when the price is good: in the big blind, heads-up, or against a small raise.
    let callAt = (hu ? 4 : late || sit.pos === 'BB' ? 6 : 8) + (raiser === 'nit' ? 2 : raiser === 'maniac' ? -1 : 0) + s;
    if (facing <= 2.5 * bb) callAt -= 1;
    if (facing >= 4 * bb) callAt += 2;
    if (share >= 0.35) {
      return score >= valueAt - (hu ? 2 : 0) ? (sit.canRaise ? bet(sit.maxRaiseTo, `all-in with ${name}`) : call(`call the big raise with ${name}`)) : fold(`${name} not strong enough for a big raise`);
    }
    const threeBet = sized(sit, facing * (sit.inPosition ? 3 : hu ? 3.5 : 4));
    if (score >= valueAt && sit.canRaise) return bet(threeBet, `3-bet for value with ${name}`);
    if (bluffCandidate && sit.canRaise && raiser !== 'station' && roll <= (hu ? 30 : 20) * style.bluff * (sit.mood?.fightBack ? 1.6 : 1)) return bet(threeBet, sit.mood?.fightBack ? `fight back: 3-bet ${name}` : `3-bet bluff with ${name}`);
    if (score >= callAt || (pair && share <= 0.08)) return call(pair && score < callAt ? `set-mine with ${name}` : `defend with ${name}`);
    const pr = priceToCall(sit, hole);
    if (pr.real >= pr.need) return call(`defend ${name}: ${pct(pr.eq)} vs their top ${pct(pr.width)}, ${pct(pr.need)} needed`);
    return fold(`${name}: ${pct(pr.eq)} vs their top ${pct(pr.width)}, ${pct(pr.need)} needed`);
  }

  // Facing a 3-bet or more.
  // Re-raise again only with a premium, or a hand well ahead of the range that re-raises us. A tight
  // re-raiser (a fish who rarely does it) has it: K-Q is crushed by A-K, Q-Q+.
  const pr = priceToCall(sit, hole);
  const premium = score >= 14 || (score >= 12 && hi === 12); // Q-Q+, A-K
  if (sit.canRaise && (premium || (pr.eq >= 0.58 && share < 0.5))) return bet(sized(sit, facing * 2.3), `4-bet ${name}: ${pct(pr.eq)} vs their top ${pct(pr.width)}`);
  if (sit.iRaised && bluffCandidate && hi >= 11 && sit.canRaise && !fish && pr.width >= 0.15 && roll <= (hu ? 14 : 8) * style.bluff) return bet(sized(sit, facing * 2.3), `4-bet bluff with ${name}`);
  if (pr.real >= pr.need) return call(`call the re-raise with ${name}: ${pct(pr.eq)} vs their top ${pct(pr.width)}, ${pct(pr.need)} needed`);
  return fold(`${name}: ${pct(pr.eq)} vs their top ${pct(pr.width)}, ${pct(pr.need)} needed`);
}

// ---------------- after the flop ----------------

function postflop(sit, style) {
  const { hole, board, pot, toCall, roll, street } = sit;
  const f = features(hole, board);
  const opps = Math.max(1, sit.opponents);
  const hu = opps === 1;
  // Heads-up after the flop: read their range from the whole hand and choose by expected value.
  if (hu && sit.villainSeat != null && Array.isArray(sit.actions)) {
    try {
      return rangePlay(sit, style, f);
    } catch (err) {
      console.error('range play failed, using the simple rules', err);
    }
  }
  const eq = equityVsRandom(hole, board, opps) / 100;
  const fair = 1 / (opps + 1);
  const strength = clamp((eq - fair) / (1 - fair), 0, 1); // 0 = average hand, 1 = the nuts
  const strongDraw = (f.flushDraw || f.oesd) && street !== 'river';
  const someEquity = (f.gutshot || f.overcards || f.backdoor) && street !== 'river';
  const main = profile(sit.aggressor || sit.mainOpponent);
  const bluff = (style.bluff * (main === 'station' ? 0.3 : main === 'nit' ? 1.4 : 1)) / opps;
  const what = `${f.made}${f.draws.length ? ` + ${f.draws[0]}` : ''}`;
  const potBet = (x) => sized(sit, sit.myBet + pot * x);

  // ---- nobody has bet: check or bet ----
  if (toCall === 0) {
    if (!sit.canRaise) return check('nothing to bet');
    const valueAt = (main === 'station' ? 0.3 : hu ? 0.32 : 0.4) + (opps - 1) * 0.02;
    if (strength >= 0.9) {
      // Out of position, check some monsters to check-raise; in position, slow-play some on dry boards.
      if (!sit.inPosition && street !== 'river' && roll <= 30 * style.bluff) return check(`check to check-raise with ${what}`);
      if (!f.wet && street !== 'river' && roll <= 20 * style.bluff) return check(`slow-play ${what}`);
      if (street === 'river' && roll <= 30) return bet(potBet(1.25), `overbet the river with ${what}`);
      return bet(potBet(f.wet ? 0.75 : 0.55), `value bet ${what} (${pct(eq)})`);
    }
    if (strength >= valueAt) {
      if (!sit.inPosition && (strength >= 0.6 || strongDraw) && street !== 'river' && roll <= 20 * style.bluff) return check(`check to check-raise with ${what}`);
      return bet(potBet(main === 'station' || (sit.tableVpip ?? 0) >= 0.5 ? 0.8 : street === 'flop' && !f.wet ? 0.4 : 0.66), `value bet ${what} (${pct(eq)})`);
    }
    // Draws: bet them as semi-bluffs, or check planning to check-raise.
    if (strongDraw) {
      if (!sit.inPosition && roll <= 30 * style.bluff) return check(`check to check-raise ${f.draws[0]}`);
      if (roll <= 65 * bluff * opps ** 0.5) return bet(potBet(0.6), `semi-bluff ${f.draws[0]}`);
    }
    // We called a bet in position last street and they've checked now: they gave up, take it.
    if (sit.floated && sit.inPosition && roll <= (street === 'river' ? 55 : 75) * Math.min(1.3, bluff * opps)) {
      return bet(potBet(street === 'river' ? 0.66 : 0.5), 'they gave up after my float: take the pot');
    }
    if (sit.hadInitiative) {
      const freq = street === 'flop' ? (f.wet ? 40 : hu ? 58 : 55) : street === 'turn' ? (someEquity ? 60 : 40) : strength < 0.15 ? (hu ? 35 : 28) : 0;
      if (roll <= freq * bluff) {
        const size = street === 'flop' ? (f.wet ? 0.66 : 0.33) : street === 'turn' ? 0.66 : 0.75;
        return bet(potBet(size), street === 'flop' ? `c-bet ${f.wet ? 'wet' : 'dry'} board` : street === 'turn' ? 'second barrel' : 'river bluff');
      }
    } else if (sit.checkedToMe && sit.inPosition && opps <= 2 && roll <= (street === 'river' ? 25 : 45) * bluff) {
      return bet(potBet(0.5), 'stab when checked to');
    } else if (!sit.inPosition && hu && (someEquity || strength >= 0.25) && roll <= 12 * style.bluff) {
      return bet(potBet(0.4), `lead out with ${what}`);
    }
    return check(`check ${what} (${pct(eq)})`);
  }

  // ---- facing a bet ----
  const potBefore = pot - toCall > 0 ? pot - toCall : pot;
  const betRatio = clamp(toCall / Math.max(1, potBefore), 0, 1.5);
  // Their betting range is stronger than random cards: weigh my hand against the hands this player
  // would bet here (pairs, draws, and bluffs as often as their style suggests). Heads-up people bet wider.
  let bluffRate = { maniac: 0.55, nit: 0.12, station: 0.08 }[main] ?? (hu ? 0.42 : 0.3);
  if (betRatio > 1) bluffRate *= 0.8;
  if (street === 'river') bluffRate *= 0.8;
  const reraised = sit.streetRaises >= 2;
  if (reraised) bluffRate *= 0.35;
  const adj = equityVsBettor(hole, board, opps, { bluffRate, minCat: reraised ? 2 : 1 }) / 100;
  let need = toCall / (pot + toCall) - callShift(sit);
  if ((strongDraw || someEquity) && sit.stack > toCall * 4) need -= strongDraw ? 0.06 : 0.03; // implied odds
  const checkedFirst = sit.iCheckedThisStreet; // they bet into my check: a check-raise spot
  const raiseTo = sized(sit, (sit.myBet + toCall) * (checkedFirst ? 3 : 2.8));

  // Big hands raise (sometimes just call to trap, mostly on the flop).
  if (sit.canRaise && (adj >= 0.7 || strength >= 0.92)) {
    if (street === 'flop' && !checkedFirst && roll <= 20) return call(`slow-play ${what}, just call`);
    return bet(raiseTo, `${checkedFirst ? 'check-raise' : 'raise'} for value with ${what} (${pct(adj)} vs their range)`);
  }
  // Draws: raise as a semi-bluff (more after checking), else call if the price is right.
  if (sit.canRaise && strongDraw && !reraised && roll <= (checkedFirst ? 40 : 25) * bluff * opps) {
    return bet(raiseTo, `${checkedFirst ? 'check-raise' : 'raise'} semi-bluff with ${f.draws[0]}`);
  }
  // Now and then raise a weaker hand with some equity as a bluff, heads-up against a player who can fold.
  if (sit.canRaise && hu && !reraised && street !== 'river' && someEquity && main !== 'station' && roll <= 8 * style.bluff) {
    return bet(raiseTo, `${checkedFirst ? 'check-raise' : 'raise'} bluff with ${what}`);
  }
  if (adj >= need) return call(`call with ${what}: ${pct(adj)} vs their range, ${pct(need)} needed`);
  // Float: in position heads-up against a modest bet, call with some equity planning to take it away later.
  if (hu && sit.inPosition && street !== 'river' && betRatio <= 0.75 && (someEquity || strength >= 0.2) && main !== 'nit' && roll <= 45 * style.bluff) {
    return call(`float with ${what}, take it away later`);
  }
  return fold(`fold ${what}: ${pct(adj)} vs their range, ${pct(need)} needed`);
}

// ---------------- heads-up: play against their range ----------------

// What they do when we put chips in: the chance they continue (call or raise) with each kind of hand.
const continues = (cls, size, style, tend, street) => clamp(likelihood(cls, 'call', size, style, tend, street) + likelihood(cls, 'raise', size, style, tend, street), 0, 1);

function rangePlay(sit, style, f) {
  const { hole, board, pot, toCall, roll, street } = sit;
  const villain = profile(sit.villainStats);
  const tend = { ...tendencies(sit.villainStats), bluffMul: sit.mood?.villainBluffMul || 1, tell: sit.tell || null };
  const { range, style: vStyle } = readRange({ hole, board, actions: sit.actions, villainSeat: sit.villainSeat, stats: sit.villainStats, profile: villain, hu: true, tend });
  const sample = equityAgainst(hole, board, range);
  const total = sample.reduce((a, s) => a + s.w, 0) || 1;
  const eq = sample.reduce((a, s) => a + s.eq * s.w, 0) / total; // my share against their whole range
  const theirs = describeRange(range);
  const what = `${f.made}${f.draws.length ? ` + ${f.draws[0]}` : ''}`;
  const river = street === 'river';
  const legal = (to) => clamp(Math.round(to), sit.minRaiseTo, sit.maxRaiseTo);
  const fish = isFish(sit);
  const realDraw = !river && (f.flushDraw || f.oesd);
  // One pair, in practice: a pair (overpair included), or two pair where one pair is the board's.
  const onePair = /pair/i.test(f.made) && !/two pair using both|^set|^trips/i.test(f.made) && (!/^Two pair/i.test(f.made) || /one pair is on the board/.test(f.made));
  // Has he called a bet after the flop on an earlier street this hand?
  const calledBefore = sit.actions.some((a) => a.seat === sit.villainSeat && a.t === 'call' && a.st !== 'preflop' && a.st !== street);

  // Expected chips back from putting in `extra` more, given who continues and how we do against them.
  const evOfBet = (extra, villainFacing, potIfCalled, t = tend) => {
    let ev = 0;
    let callW = 0;
    let winW = 0;
    for (const s of sample) {
      const c = continues(s.cls, villainFacing / Math.max(1, pot), vStyle, t, street);
      ev += s.w * (c * (s.eq * potIfCalled - extra) + (1 - c) * pot);
      callW += s.w * c;
      winW += s.w * c * s.eq;
    }
    return { ev: ev / total, called: callW / total, winWhenCalled: callW ? winW / callW : 0 };
  };

  // ---- nobody has bet: check, or bet one of a few sizes ----
  if (toCall === 0) {
    // Did they check to us this street? Then their range is weak, and how often they fold after
    // checking (not their overall fold rate, which includes the times they have something) decides
    // whether a small stab works.
    const theyChecked = sit.actions.some((a) => a.st === street && a.seat === sit.villainSeat && a.t === 'check');
    const betTend = theyChecked ? { ...tend, foldToBet: tend.checkFold ?? null, riverCall: tend.checkFold != null ? 1 - tend.checkFold : null } : tend;
    // Checking: in position the street ends and we see a showdown share. Out of position they act next:
    // they may bet (strong hands, and bluffs), and we call when it pays, which picks off their bluffs.
    let checkEv = eq * pot;
    let checkNote = '';
    if (!sit.inPosition) {
      const b = pot * 0.66;
      let betW = 0, betWin = 0, quietEv = 0, callEv = 0;
      for (const s of sample) {
        const pb = likelihood(s.cls, 'bet', 0.66, vStyle, tend, street);
        betW += s.w * pb;
        betWin += s.w * pb * s.eq;
        quietEv += s.w * (1 - pb) * s.eq * pot;
        callEv += s.w * pb * (s.eq * (pot + 2 * b) - b);
      }
      const eqVsBet = betW ? betWin / betW : 0;
      const weCall = eqVsBet * (pot + 2 * b) - b > 0;
      checkEv = (quietEv + (weCall ? callEv : 0)) / total;
      checkNote = `; if they bet I ${weCall ? 'call' : 'fold'} (${pct(eqVsBet)} vs their betting range)`;
    }
    const options = [{ kind: 'check', ev: checkEv }];
    if (sit.canRaise) {
      // Sensible sizes: up to the pot before the river; overbets up to twice the pot on the river;
      // all-in only when the stack is small next to the pot (or it is the river and a 2x overbet covers it).
      const shortStack = sit.maxRaiseTo - sit.myBet <= pot * (river ? 2 : 1.5);
      const sizes = [[0.33, 'a third of the pot'], [0.5, 'half the pot'], [0.66, 'two thirds of the pot'], [1, 'the pot'], ...(river ? [[1.5, 'an overbet'], [2, 'twice the pot']] : []), ...(shortStack ? [[null, 'all-in']] : [])];
      const seen = new Set();
      for (const [x, label] of sizes) {
        const to = x == null ? sit.maxRaiseTo : legal(sit.myBet + pot * x);
        if (seen.has(to)) continue;
        seen.add(to);
        const b = to - sit.myBet;
        const r = evOfBet(b, b, pot + 2 * b, theyChecked ? betTend : tend);
        // (When he checks he is weak, and he folds more to a real bet than to a tiny one: up to two thirds.)
        const smallStab = theyChecked && x != null && x <= 0.66;
        // On the river nothing is left to protect: bet for value only when called by worse more often
        // than not, or as a bluff with a hand that can't win a showdown. Middling hands check and catch.
        if (river && r.winWhenCalled < 0.55 && eq >= 0.42) continue;
        // A bet that is called most of the time and loses most of those is burning money,
        // unless it is a real draw before the river (and not against a fish, who calls anyway).
        if (r.called > 0.55 && r.winWhenCalled < 0.45 && !(realDraw && !fish)) continue;
        // Against a fish: value, plus small stabs when he checks to us (he gives up a lot then).
        // Never a big bluff into him.
        if (fish && r.winWhenCalled < 0.55 && !smallStab) continue;
        // Size by strength against a fish: thin value small (he calls with worse), big hands big.
        if (fish && r.winWhenCalled < 0.72 && (x == null || x > 0.5)) continue;
        // Pot control: one pair (an overpair, or two pair with one pair on the board, included) does
        // not get the whole stack in once he has called before: at most two thirds of the pot, no
        // overbet and no all-in, unless the stack is already small next to the pot.
        if (onePair && calledBefore && (x == null || x > 0.66) && !(x == null && sit.maxRaiseTo - sit.myBet <= pot * 1.2)) continue;
        // Mood leans on bluffs: bolder when confident or tilted, straighter after being caught.
        const lean = r.winWhenCalled < 0.5 && !fish ? pot * 0.06 * ((sit.mood?.bluffMul ?? 1) - 1) : 0;
        options.push({ kind: 'bet', to, label, ...r, ev: r.ev + lean });
      }
    }
    // Trapping: betting a monster on a dry board makes them fold the hands that would have paid later.
    // Checking lets them bluff, or catch a piece and pay off on later streets, more so against players
    // who bet when checked to. A wet board (free cards that can beat us) or a station (who pays anyway)
    // makes it worth less.
    let trap = false;
    const bestBet = options.filter((o) => o.kind === 'bet').sort((a, b) => b.ev - a.ev)[0];
    if (!river && eq >= 0.8 && bestBet && !fish) {
      const stab = tend.stab ?? (villain === 'maniac' ? 0.6 : villain === 'nit' ? 0.2 : 0.35);
      const streetsLeft = street === 'flop' ? 2 : 1;
      const bonus = (1 - bestBet.called) * pot * (0.25 + 0.6 * stab) * streetsLeft * (f.wet ? 0.35 : 1) * (villain === 'station' ? 0.4 : 1);
      const chk = options.find((o) => o.kind === 'check');
      chk.ev += bonus;
      chk.trapBonus = bonus;
    }
    options.sort((a, b) => b.ev - a.ev);
    let pick = options[0];
    // Mix close decisions so the bot isn't predictable.
    if (options[1] && pick.ev - options[1].ev < pot * 0.05 && roll <= 35) pick = options[1];
    // Never the same line every time: now and then bet a trap hand anyway, or check one we'd bet.
    if (pick.kind === 'check' && pick.trapBonus && roll >= 85) pick = bestBet;
    else if (pick.kind === 'bet' && !river && eq >= 0.8 && !fish && roll <= 12 * style.bluff) { pick = options.find((o) => o.kind === 'check'); trap = true; }
    if (pick.kind === 'check' && (pick.trapBonus || trap)) {
      const stabNote = tend.stab != null ? `they bet ${pct(tend.stab)} when checked to` : 'let them bet';
      return check(`trap: check ${what} (${pct(eq)} vs their range); a bet would fold out ${pct(1 - bestBet.called)}, so show weakness, ${stabNote}`);
    }
    if (pick.kind === 'check') {
      const best = options.find((o) => o.kind === 'bet');
      return check(`check ${what}: ${pct(eq)} vs their range (${theirs})${best ? `; a bet is called ${pct(best.called)} and wins ${pct(best.winWhenCalled)} then` : ''}${checkNote}`);
    }
    const why = pick.winWhenCalled >= 0.5 ? (fish ? 'for value against a calling station' : 'for value') : theyChecked && pick.called < 0.55 ? `to take it away (he checked; folds ${tend.checkFold != null ? pct(tend.checkFold) : 'often'} after checking)` : !river && eq >= 0.5 ? 'for protection' : 'as a bluff';
    return bet(pick.to, `bet ${pick.label} ${why} with ${what}: called ${pct(pick.called)}, wins ${pct(pick.winWhenCalled)} when called (their range: ${theirs})`);
  }

  // ---- facing a bet: fold, call, or raise ----
  const need = toCall / (pot + toCall);
  const drawing = !river && (f.flushDraw || f.oesd);
  const implied = drawing && sit.stack > toCall * 4 ? pot * 0.06 : 0;
  // Calling before the river with a weak hand rarely realises its share: the bettor keeps betting on
  // later streets, and no pair or a weak pair has to fold or pay off. Real pairs keep it; draws nearly.
  const noPair = /high$|on the board only/.test(f.made);
  const weakPair = /^weak pair|pocket pair below/.test(f.made);
  const realise = river ? 1 : noPair || weakPair ? (realDraw ? 0.9 : sit.inPosition ? 0.75 : 0.65) : 1;
  const evCall = eq * realise * (pot + toCall) - toCall + implied + callShift(sit) * (pot + toCall);
  const options = [{ kind: 'fold', ev: 0 }, { kind: 'call', ev: evCall }];
  if (sit.canRaise) {
    const theirBet = sit.myBet + toCall;
    // Raise about 3x; shoving is an option only when the stack is small next to the pot.
    const raiseSizes = [[2.8, 'raise'], ...(sit.maxRaiseTo - sit.myBet <= (pot + toCall) * 2 ? [[null, 'all-in']] : [])];
    for (const [mult, label] of raiseSizes) {
      const to = mult == null ? sit.maxRaiseTo : legal(theirBet * mult + (pot - theirBet - sit.myBet) * 0.3);
      if (options.some((o) => o.to === to)) continue;
      const extra = to - sit.myBet;
      const potIfCalled = pot + extra + (to - theirBet);
      const r = evOfBet(extra, to - theirBet, potIfCalled);
      // Raising a fish is for value only: he calls, so a raise must win most of the time when called.
      if (fish && r.winWhenCalled < 0.6) continue;
      // One pair never re-raises a raise: it may call one when the price is right, never put more in.
      if (onePair && sit.streetRaises >= 2) continue;
      // Against anyone, a bluff-raise needs a real chance they fold.
      if (r.winWhenCalled < 0.45 && r.called > 0.4) continue;
      options.push({ kind: 'raise', to, label, ...r });
    }
  }
  // With a monster before the river, just calling keeps their bluffs and weaker hands in for the next
  // street, where they may bet again; raising folds them out now. Credit the call for that.
  let slowCall = false;
  if (!river && eq >= 0.8) {
    const weakShare = sample.reduce((a, s) => a + (['air', 'weak', 'draw'].includes(s.cls) ? s.w : 0), 0) / total;
    const callOpt = options.find((o) => o.kind === 'call');
    callOpt.ev += weakShare * pot * 0.3 * (street === 'flop' ? 2 : 1) * (f.wet ? 0.4 : 1);
    slowCall = true;
  }
  options.sort((a, b) => b.ev - a.ev);
  let pick = options[0];
  if (options[1] && options[1].kind !== 'fold' && pick.ev - options[1].ev < pot * 0.04 && roll <= 30) pick = options[1];
  // Not always the same line with a monster: about a third of the time just call even when raising is best.
  if (slowCall && pick.kind === 'raise' && roll <= 35) pick = options.find((o) => o.kind === 'call');
  if (slowCall && pick.kind === 'call') return call(`slow-play ${what}: just call (${pct(eq)} vs their range), keep their bluffs in`);
  // Float now and then: in position, call a modest bet with a little equity to take the pot away later.
  // Gut feeling: a close fold, but the mood says not against this guy (tilt, a grudge, he's tilting).
  if (pick.kind === 'fold' && callShift(sit) >= 0.03 && evCall > -pot * 0.08 && roll <= 45) {
    return call(`gut call: ${sit.mood?.label || 'feels wrong to fold'} (${pct(eq)} vs their range)`);
  }
  // (Not against a fish: when he bets he has something, and he does not give up later.)
  if (pick.kind === 'fold' && sit.inPosition && !river && !fish && evCall > -pot * 0.12 && eq >= 0.2 && villain !== 'nit' && roll <= 30 * style.bluff) {
    return call(`float with ${what} (${pct(eq)} vs their range), take it away later`);
  }
  const vs = `${pct(eq)} vs their range (${theirs}), ${pct(need)} needed`;
  if (pick.kind === 'fold') return fold(`fold ${what}: ${vs}`);
  if (pick.kind === 'call') return call(`call with ${what}: ${vs}`);
  return bet(pick.to, `${sit.iCheckedThisStreet ? 'check-raise' : pick.label === 'all-in' ? 'shove' : 'raise'} with ${what}: they continue ${pct(pick.called)}, wins ${pct(pick.winWhenCalled)} then (their range: ${theirs})`);
}
